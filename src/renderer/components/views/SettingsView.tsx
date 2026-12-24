import React, { useState, useCallback, useEffect, useId, useRef } from 'react';
import { useSettingsStore } from '../../stores/settingsStore';
import { useAuthStore } from '../../stores/authStore';
import { useUpdateStore } from '../../stores/updateStore';
import { useWebDavStore } from '../../stores/webdavStore';
import {
  APP_NAME,
  APP_VERSION,
  CLIPBOARD_DEFAULTS,
  AUTO_BACKUP_DEFAULTS,
  PASSPHRASE_DEFAULTS,
} from '../../../shared/constants';
import { generatePassphrase } from '../../../shared/passwordGenerator';
import { useTranslation, t as translate } from '../../i18n/useTranslation';
import { useExtensionStatus } from '../../hooks/useExtensionStatus';
import ImportDialog from '../import-export/ImportDialog';
import ExportDialog from '../import-export/ExportDialog';
import ShortcutRecorder from '../settings/ShortcutRecorder';
import SnapshotRestoreDialog from '../settings/SnapshotRestoreDialog';
import RecoveryKitModal from '../security/RecoveryKitModal';
import ConfirmDialog from '../ui/ConfirmDialog';
import { useToast } from '../../hooks/useToast';
import type {
  GeneratedRecoveryKit,
  RecoveryKitInfo,
  AutoBackupSnapshotInfo,
  SnapshotRestoreResult,
  AppLifecyclePreferences,
  AppLocale,
  GeneratorMode,
  PassphraseSeparator,
  SecurityAuditEvent,
  KeyfileStatus,
  TrustedExtensionClient,
  WebDavSyncStatus,
} from '../../../shared/types';

const AUDIT_PAGE_SIZE = 50;
type AuditFilter = 'all' | 'critical' | 'warning' | 'extension';
const AUDIT_FILTERS: readonly AuditFilter[] = ['all', 'critical', 'warning', 'extension'];

function getAuditFilterParams(filter: AuditFilter): {
  severity?: 'critical' | 'warning';
  source?: 'extension';
} {
  if (filter === 'critical') return { severity: 'critical' };
  if (filter === 'warning') return { severity: 'warning' };
  if (filter === 'extension') return { source: 'extension' };
  return {};
}

function getIntlLocale(locale: string): string {
  return locale === 'id' ? 'id-ID' : 'en-US';
}

function formatAuditRelativeTime(createdAt: number, locale: string): string {
  const diffSeconds = Math.round((createdAt - Date.now()) / 1000);
  try {
    const rtf = new Intl.RelativeTimeFormat(getIntlLocale(locale), { numeric: 'auto' });
    const abs = Math.abs(diffSeconds);
    if (abs < 60) return rtf.format(diffSeconds, 'second');
    if (abs < 3600) return rtf.format(Math.round(diffSeconds / 60), 'minute');
    if (abs < 86400) return rtf.format(Math.round(diffSeconds / 3600), 'hour');
    if (abs < 2592000) return rtf.format(Math.round(diffSeconds / 86400), 'day');
    if (abs < 31536000) return rtf.format(Math.round(diffSeconds / 2592000), 'month');
    return rtf.format(Math.round(diffSeconds / 31536000), 'year');
  } catch {
    return new Date(createdAt).toLocaleString();
  }
}

function formatAuditFullDate(createdAt: number, locale: string): string {
  try {
    return new Date(createdAt).toLocaleString(getIntlLocale(locale));
  } catch {
    return new Date(createdAt).toISOString();
  }
}

const AUDIT_SEVERITY_BADGE_CLASSES: Record<SecurityAuditEvent['severity'], string> = {
  info: 'bg-surface-100 text-surface-600 dark:bg-surface-800 dark:text-surface-300',
  warning: 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300',
  critical: 'bg-danger-50 text-danger-500 dark:bg-danger-500/10 dark:text-danger-400',
};

const AUDIT_SOURCE_BADGE_CLASSES: Record<SecurityAuditEvent['source'], string> = {
  desktop: 'bg-accent-50 text-accent-700 dark:bg-accent-900/30 dark:text-accent-300',
  extension: 'bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300',
  quick_picker: 'bg-violet-100 text-violet-700 dark:bg-violet-900/40 dark:text-violet-300',
  system: 'bg-surface-200 text-surface-700 dark:bg-surface-700 dark:text-surface-200',
};

const WEBDAV_STATUS_BADGE_CLASSES: Record<WebDavSyncStatus, string> = {
  idle: 'bg-surface-100 text-surface-600 dark:bg-surface-800 dark:text-surface-300',
  syncing: 'bg-accent-50 text-accent-700 dark:bg-accent-900/30 dark:text-accent-300',
  synced: 'bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-300',
  conflict: 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300',
  pending_retry: 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300',
  error: 'bg-danger-50 text-danger-500 dark:bg-danger-500/10 dark:text-danger-400',
};

const AUTO_LOCK_OPTIONS = [
  { value: 60000, labelKey: 'settings.autoLock.1min' },
  { value: 300000, labelKey: 'settings.autoLock.5min' },
  { value: 900000, labelKey: 'settings.autoLock.15min' },
  { value: 0, labelKey: 'settings.autoLock.never' },
] as const;

const SHORTCUT_ACTIONS = ['QUICK_PICKER', 'LOCK_VAULT', 'COPY_PASSWORD', 'COPY_USERNAME'] as const;

type ShortcutActionKey = (typeof SHORTCUT_ACTIONS)[number];

type ThemeOption = 'light' | 'dark' | 'system';

export default function SettingsView(): React.ReactElement {
  const { settings, loadSettings, updateSetting } = useSettingsStore();
  const { changePassword, activeVaultName, loadVaults, refreshActiveVaultName } = useAuthStore();
  const { showSuccess, showError } = useToast();
  const { t, locale, setLocale } = useTranslation();
  const { status: extStatus, isLoading: extLoading, install, openStore } = useExtensionStatus();
  const updateStatus = useUpdateStore((state) => state.status);
  const updateInfo = useUpdateStore((state) => state.availableInfo);
  const updateProgress = useUpdateStore((state) => state.progress);
  const updateError = useUpdateStore((state) => state.error);
  const lastCheckedAt = useUpdateStore((state) => state.lastCheckedAt);
  const checkForUpdates = useUpdateStore((state) => state.checkForUpdates);
  const downloadUpdate = useUpdateStore((state) => state.downloadUpdate);
  const quitAndInstall = useUpdateStore((state) => state.quitAndInstall);

  const [activeSection, setActiveSection] = useState<string>('general');
  const [showResetUsageConfirm, setShowResetUsageConfirm] = useState(false);
  const [usageResetMessage, setUsageResetMessage] = useState<string | null>(null);
  const [changePasswordOpen, setChangePasswordOpen] = useState(false);
  const [oldPassword, setOldPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [passwordError, setPasswordError] = useState('');
  const [passwordSuccess, setPasswordSuccess] = useState('');
  const [isChangingPassword, setIsChangingPassword] = useState(false);
  const [recoveryInfo, setRecoveryInfo] = useState<RecoveryKitInfo | null>(null);
  const [recoveryPassword, setRecoveryPassword] = useState('');
  const [recoveryError, setRecoveryError] = useState('');
  const [isGeneratingRecovery, setIsGeneratingRecovery] = useState(false);
  const [showRecoveryKitModal, setShowRecoveryKitModal] = useState(false);
  const [generatedKit, setGeneratedKit] = useState<GeneratedRecoveryKit | null>(null);
  const recoveryErrorId = useId();
  const [showImportDialog, setShowImportDialog] = useState(false);
  const [showExportDialog, setShowExportDialog] = useState(false);
  const [installingHost, setInstallingHost] = useState(false);
  const [shortcutBindings, setShortcutBindings] = useState<Record<string, string> | null>(null);
  const [snapshots, setSnapshots] = useState<AutoBackupSnapshotInfo[]>([]);
  const [isCreatingSnapshot, setIsCreatingSnapshot] = useState(false);
  const [snapshotError, setSnapshotError] = useState('');
  const [restoreTarget, setRestoreTarget] = useState<AutoBackupSnapshotInfo | null>(null);
  const [deleteSnapshotTarget, setDeleteSnapshotTarget] = useState<AutoBackupSnapshotInfo | null>(
    null,
  );
  const [lifecyclePrefs, setLifecyclePrefs] = useState<AppLifecyclePreferences>({
    closeToTray: true,
    startMinimized: false,
    launchAtStartup: false,
    locale: 'en',
    contentProtection: true,
    concealClipboard: true,
  });
  const [lifecycleError, setLifecycleError] = useState('');
  const [auditEvents, setAuditEvents] = useState<SecurityAuditEvent[]>([]);
  const [auditTotal, setAuditTotal] = useState(0);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditLoadingMore, setAuditLoadingMore] = useState(false);
  const [auditError, setAuditError] = useState('');
  const [auditFilter, setAuditFilter] = useState<AuditFilter>('all');
  const [auditSearch, setAuditSearch] = useState('');
  const [showClearAuditConfirm, setShowClearAuditConfirm] = useState(false);
  const [trustedClients, setTrustedClients] = useState<TrustedExtensionClient[]>([]);
  const [trustedLoading, setTrustedLoading] = useState(false);
  const [trustedError, setTrustedError] = useState('');
  const [trustedBusyId, setTrustedBusyId] = useState<string | null>(null);
  const [trustedRevokeTarget, setTrustedRevokeTarget] = useState<TrustedExtensionClient | null>(
    null,
  );
  const passwordErrorId = useId();

  // Optional Keyfile 2FA (v0.12.0): security card state.
  const [keyfileStatus, setKeyfileStatus] = useState<KeyfileStatus>({
    enabled: false,
    fingerprint: null,
  });
  const [keyfileAction, setKeyfileAction] = useState<'none' | 'enable' | 'rotate' | 'remove'>(
    'none',
  );
  const [keyfilePassword, setKeyfilePassword] = useState('');
  const [keyfileCurrentPath, setKeyfileCurrentPath] = useState('');
  const [keyfileCurrentName, setKeyfileCurrentName] = useState('');
  const [keyfileNewPath, setKeyfileNewPath] = useState('');
  const [keyfileNewName, setKeyfileNewName] = useState('');
  const [keyfileNewFingerprint, setKeyfileNewFingerprint] = useState('');
  const [keyfileError, setKeyfileError] = useState('');
  const [keyfileSuccess, setKeyfileSuccess] = useState('');
  const [keyfileBusy, setKeyfileBusy] = useState(false);
  const keyfileErrorId = useId();

  // Built-in Zero-Knowledge WebDAV Sync (v0.17.0 Fase 3): configuration card.
  const webDavConfig = useWebDavStore((state) => state.config);
  const webDavStatus = useWebDavStore((state) => state.status);
  const webDavLastSyncedAt = useWebDavStore((state) => state.lastSyncedAt);
  const webDavLastError = useWebDavStore((state) => state.lastError);
  const isSavingWebDav = useWebDavStore((state) => state.isSaving);
  const isTestingWebDav = useWebDavStore((state) => state.isTesting);
  const isSyncingWebDav = useWebDavStore((state) => state.isSyncing);
  const loadWebDavConfig = useWebDavStore((state) => state.loadConfig);
  const saveWebDavConfig = useWebDavStore((state) => state.saveConfig);
  const clearWebDavConfig = useWebDavStore((state) => state.clearConfig);
  const testWebDavConnection = useWebDavStore((state) => state.testConnection);
  const syncWebDavNow = useWebDavStore((state) => state.syncNow);
  const [webDavEnabled, setWebDavEnabled] = useState(false);
  const [webDavServerUrl, setWebDavServerUrl] = useState('');
  const [webDavUsername, setWebDavUsername] = useState('');
  const [webDavRemotePath, setWebDavRemotePath] = useState('/SecurePass');
  const [webDavAutoSyncUnlock, setWebDavAutoSyncUnlock] = useState(true);
  const [webDavAutoSyncSave, setWebDavAutoSyncSave] = useState(true);
  const [webDavAllowInsecureLocalhost, setWebDavAllowInsecureLocalhost] = useState(false);
  const [webDavPeriodicInterval, setWebDavPeriodicInterval] = useState(15);
  const [webDavMessage, setWebDavMessage] = useState('');
  const [webDavError, setWebDavError] = useState('');
  const [showDisconnectWebDavConfirm, setShowDisconnectWebDavConfirm] = useState(false);
  // SECURITY: keep the WebDAV password in an uncontrolled input ref and wipe it
  // immediately after submit and on unmount instead of holding it in state.
  const webDavPasswordRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!webDavConfig) return;
    setWebDavEnabled(webDavConfig.enabled);
    setWebDavServerUrl(webDavConfig.serverUrl);
    setWebDavUsername(webDavConfig.username);
    setWebDavRemotePath(webDavConfig.remotePath || '/SecurePass');
    setWebDavAutoSyncUnlock(webDavConfig.autoSyncOnUnlock);
    setWebDavAutoSyncSave(webDavConfig.autoSyncOnSave);
    setWebDavAllowInsecureLocalhost(webDavConfig.allowInsecureLocalhost);
    setWebDavPeriodicInterval(webDavConfig.periodicSyncIntervalMinutes ?? 15);
  }, [webDavConfig]);

  useEffect(() => {
    if (activeSection === 'data') {
      void loadWebDavConfig();
    }
  }, [activeSection, loadWebDavConfig]);

  useEffect(() => {
    return () => {
      // Wipe whatever password DOM node is still mounted when SettingsView unmounts.
      if (webDavPasswordRef.current) {
        // eslint-disable-next-line react-hooks/exhaustive-deps
        webDavPasswordRef.current.value = '';
      }
    };
  }, []);

  const buildWebDavInput = useCallback(() => {
    const password = webDavPasswordRef.current?.value ?? '';
    return {
      enabled: webDavEnabled,
      serverUrl: webDavServerUrl,
      username: webDavUsername,
      remotePath: webDavRemotePath,
      autoSyncOnUnlock: webDavAutoSyncUnlock,
      autoSyncOnSave: webDavAutoSyncSave,
      allowInsecureLocalhost: webDavAllowInsecureLocalhost,
      periodicSyncIntervalMinutes: webDavPeriodicInterval,
      ...(password.length > 0 ? { password } : {}),
    };
  }, [
    webDavAllowInsecureLocalhost,
    webDavAutoSyncSave,
    webDavAutoSyncUnlock,
    webDavEnabled,
    webDavPeriodicInterval,
    webDavRemotePath,
    webDavServerUrl,
    webDavUsername,
  ]);

  const wipeWebDavPasswordField = useCallback(() => {
    if (webDavPasswordRef.current) {
      webDavPasswordRef.current.value = '';
    }
  }, []);

  const handleTestWebDav = useCallback(async () => {
    setWebDavError('');
    setWebDavMessage('');
    const result = await testWebDavConnection(buildWebDavInput());
    if (result.ok) {
      setWebDavMessage(t('settings.sync.webdav.testSuccess'));
    } else {
      setWebDavError(result.message || t('settings.sync.webdav.testFailed'));
    }
  }, [buildWebDavInput, t, testWebDavConnection]);

  const handleSaveWebDav = useCallback(async () => {
    setWebDavError('');
    setWebDavMessage('');
    const input = buildWebDavInput();
    wipeWebDavPasswordField();
    const result = await saveWebDavConfig(input);
    if (result.success) {
      setWebDavMessage(t('settings.sync.webdav.saved'));
    } else {
      setWebDavError(result.error || t('settings.sync.webdav.errors.saveFailed'));
    }
  }, [buildWebDavInput, saveWebDavConfig, t, wipeWebDavPasswordField]);

  const handleSyncWebDavNow = useCallback(async () => {
    setWebDavError('');
    setWebDavMessage('');
    const result = await syncWebDavNow();
    if (result.success) {
      if (result.outcome === 'conflict') {
        setWebDavMessage(t('settings.sync.webdav.syncConflict'));
      } else {
        setWebDavMessage(t('settings.sync.webdav.syncCompleted'));
      }
    } else {
      setWebDavError(result.error || t('settings.sync.webdav.errors.syncFailed'));
    }
  }, [syncWebDavNow, t]);

  const handleConfirmDisconnectWebDav = useCallback(async () => {
    setShowDisconnectWebDavConfirm(false);
    setWebDavError('');
    setWebDavMessage('');
    wipeWebDavPasswordField();
    const result = await clearWebDavConfig();
    if (result.success) {
      setWebDavEnabled(false);
      setWebDavServerUrl('');
      setWebDavUsername('');
      setWebDavRemotePath('/SecurePass');
      setWebDavAutoSyncUnlock(true);
      setWebDavAutoSyncSave(true);
      setWebDavAllowInsecureLocalhost(false);
      setWebDavPeriodicInterval(15);
      setWebDavMessage(t('settings.sync.webdav.disconnected'));
      showSuccess(t('settings.sync.webdav.disconnected'));
    } else {
      const message = result.error || t('settings.sync.webdav.errors.clearFailed');
      setWebDavError(message);
      showError(message);
    }
  }, [clearWebDavConfig, showError, showSuccess, t, wipeWebDavPasswordField]);

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  // App-level background preferences live outside the vault database
  // (main-process owned), so they load through the dedicated app API.
  useEffect(() => {
    let cancelled = false;
    window.electron.app
      .getLifecyclePrefs()
      .then((result) => {
        if (!cancelled && result.success && result.data) {
          setLifecyclePrefs(result.data);
        }
      })
      .catch(() => {
        // Keep local defaults; the toggles remain usable.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleLifecycleToggle = useCallback(
    async (key: keyof AppLifecyclePreferences, value: boolean) => {
      setLifecycleError('');
      const next: AppLifecyclePreferences = { ...lifecyclePrefs, [key]: value };
      // "Start minimized" only makes sense with launch-at-startup.
      if (key === 'launchAtStartup' && !value) {
        next.startMinimized = false;
      }
      try {
        const result = await window.electron.app.setLifecyclePrefs(next);
        if (result.success && result.data) {
          setLifecyclePrefs(result.data);
        } else {
          setLifecycleError(t('settings.desktop.updateFailed'));
        }
      } catch {
        setLifecycleError(t('settings.desktop.updateFailed'));
      }
    },
    [lifecyclePrefs, t],
  );

  // SECURITY: Clear password fields from React state on unmount to minimize
  // the window where plaintext passwords are held in memory.
  useEffect(() => {
    return () => {
      setOldPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setRecoveryPassword('');
      setKeyfilePassword('');
      setKeyfileCurrentPath('');
      setKeyfileCurrentName('');
      setKeyfileNewPath('');
      setKeyfileNewName('');
      setKeyfileNewFingerprint('');
    };
  }, []);

  const handleThemeChange = useCallback(
    (theme: ThemeOption) => {
      updateSetting('theme', theme);
    },
    [updateSetting],
  );

  const handleLocaleChange = useCallback(
    async (nextLocale: AppLocale) => {
      setLifecycleError('');
      await setLocale(nextLocale);
      try {
        const result = await window.electron.app.setLifecyclePrefs({ locale: nextLocale });
        if (result.success && result.data) {
          setLifecyclePrefs(result.data);
        } else {
          setLifecycleError(t('settings.desktop.updateFailed'));
        }
      } catch {
        setLifecycleError(t('settings.desktop.updateFailed'));
      }
    },
    [setLocale, t],
  );

  const handleChangePassword = useCallback(async () => {
    setPasswordError('');
    setPasswordSuccess('');
    if (!oldPassword) {
      setPasswordError(t('auth.error.currentPasswordRequired'));
      return;
    }
    if (newPassword.length < 8) {
      setPasswordError(t('auth.error.newPasswordTooShort'));
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordError(t('auth.error.newPasswordMismatch'));
      return;
    }
    setIsChangingPassword(true);
    try {
      await changePassword(oldPassword, newPassword);
      setPasswordSuccess(t('auth.success.passwordChanged'));
      setOldPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setTimeout(() => {
        setChangePasswordOpen(false);
        setPasswordSuccess('');
      }, 2000);
    } catch (err) {
      setPasswordError(err instanceof Error ? err.message : t('auth.error.failedChangePassword'));
    } finally {
      setIsChangingPassword(false);
    }
  }, [oldPassword, newPassword, confirmPassword, changePassword, t]);

  // Fill the new-password fields with a generated passphrase using the
  // configured passphrase defaults (Fase 4).
  const handleGeneratePassphrase = useCallback(() => {
    const result = generatePassphrase({
      wordCount: settings.defaultPassphraseWords,
      separator: settings.defaultPassphraseSeparator,
      capitalize: settings.defaultPassphraseCapitalize,
      includeNumber: settings.defaultPassphraseIncludeNumber,
    });
    setNewPassword(result.value);
    setConfirmPassword(result.value);
    setPasswordError('');
  }, [
    settings.defaultPassphraseWords,
    settings.defaultPassphraseSeparator,
    settings.defaultPassphraseCapitalize,
    settings.defaultPassphraseIncludeNumber,
  ]);

  const loadRecoveryStatus = useCallback(async () => {
    try {
      const result = await window.electron.auth.getRecoveryStatus();
      if (result.success && result.data) {
        setRecoveryInfo(result.data);
      }
    } catch {
      // Non-fatal: keep last known status (or null).
    }
  }, []);

  useEffect(() => {
    if (activeSection === 'security') {
      void loadRecoveryStatus();
    }
  }, [activeSection, loadRecoveryStatus]);

  const loadKeyfileStatus = useCallback(async () => {
    try {
      const result = await window.electron?.auth?.getKeyfileStatus?.();
      if (result?.success && result.data) {
        setKeyfileStatus(result.data);
      }
    } catch {
      // Non-fatal: keep last known status.
    }
  }, []);

  useEffect(() => {
    if (activeSection === 'security') {
      void loadKeyfileStatus();
    }
  }, [activeSection, loadKeyfileStatus]);

  const loadTrustedClients = useCallback(async () => {
    setTrustedLoading(true);
    setTrustedError('');
    try {
      const extensionApi = window.electron?.extension;
      if (!extensionApi || typeof extensionApi.listTrusted !== 'function') {
        setTrustedClients([]);
        return;
      }
      const result = await extensionApi.listTrusted();
      if (result?.success && Array.isArray(result.data)) {
        setTrustedClients(result.data);
      } else {
        setTrustedError(translate('settings.security.trustedBrowsers.loadError'));
      }
    } catch {
      setTrustedError(translate('settings.security.trustedBrowsers.loadError'));
    } finally {
      setTrustedLoading(false);
    }
  }, []);

  useEffect(() => {
    if (activeSection === 'security') {
      void loadTrustedClients();
    }
  }, [activeSection, loadTrustedClients]);

  const handleConfirmRevokeTrusted = useCallback(async () => {
    const target = trustedRevokeTarget;
    if (!target) return;
    setTrustedBusyId(target.clientId);
    setTrustedError('');
    try {
      const extensionApi = window.electron?.extension;
      if (!extensionApi || typeof extensionApi.revokeTrusted !== 'function') {
        setTrustedError(translate('settings.security.trustedBrowsers.revokeError'));
        return;
      }
      const result = await extensionApi.revokeTrusted(target.clientId);
      if (!result?.success) {
        setTrustedError(
          result?.error || translate('settings.security.trustedBrowsers.revokeError'),
        );
      }
      await loadTrustedClients();
    } catch {
      setTrustedError(translate('settings.security.trustedBrowsers.revokeError'));
    } finally {
      setTrustedBusyId(null);
      setTrustedRevokeTarget(null);
    }
  }, [trustedRevokeTarget, loadTrustedClients]);

  const resetKeyfileFields = useCallback(() => {
    setKeyfilePassword('');
    setKeyfileCurrentPath('');
    setKeyfileCurrentName('');
    setKeyfileNewPath('');
    setKeyfileNewName('');
    setKeyfileNewFingerprint('');
    setKeyfileError('');
  }, []);

  const beginKeyfileAction = useCallback(
    (action: 'enable' | 'rotate' | 'remove') => {
      resetKeyfileFields();
      setKeyfileSuccess('');
      setKeyfileAction(action);
    },
    [resetKeyfileFields],
  );

  const cancelKeyfileAction = useCallback(() => {
    resetKeyfileFields();
    setKeyfileAction('none');
  }, [resetKeyfileFields]);

  const pickKeyfileFile = useCallback(
    async (target: 'current' | 'new') => {
      setKeyfileError('');
      if (!window.electron?.auth?.selectKeyfileDialog) {
        setKeyfileError(t('keyfile.error.unavailable'));
        return;
      }
      try {
        const result = await window.electron.auth.selectKeyfileDialog();
        if (!result.success) {
          setKeyfileError(result.error || t('keyfile.error.selectFailed'));
          return;
        }
        if (!result.data) return; // Cancelled
        if (target === 'current') {
          setKeyfileCurrentPath(result.data.filePath);
          setKeyfileCurrentName(result.data.fileName);
        } else {
          setKeyfileNewPath(result.data.filePath);
          setKeyfileNewName(result.data.fileName);
          setKeyfileNewFingerprint(result.data.fingerprint);
        }
      } catch (err) {
        setKeyfileError(err instanceof Error ? err.message : t('keyfile.error.selectFailed'));
      }
    },
    [t],
  );

  const generateNewKeyfile = useCallback(async () => {
    setKeyfileError('');
    if (!window.electron?.auth?.generateKeyfileDialog) {
      setKeyfileError(t('keyfile.error.unavailable'));
      return;
    }
    try {
      const result = await window.electron.auth.generateKeyfileDialog();
      if (!result.success) {
        setKeyfileError(result.error || t('keyfile.error.generateFailed'));
        return;
      }
      if (!result.data) return; // Cancelled
      setKeyfileNewPath(result.data.filePath);
      setKeyfileNewName(result.data.fileName);
      setKeyfileNewFingerprint(result.data.fingerprint);
    } catch (err) {
      setKeyfileError(err instanceof Error ? err.message : t('keyfile.error.generateFailed'));
    }
  }, [t]);

  const handleKeyfileSubmit = useCallback(async () => {
    setKeyfileError('');
    setKeyfileSuccess('');
    if (!keyfilePassword) {
      setKeyfileError(t('auth.error.currentPasswordRequired'));
      return;
    }
    if ((keyfileAction === 'rotate' || keyfileAction === 'remove') && !keyfileCurrentPath) {
      setKeyfileError(t('keyfile.error.currentRequired'));
      return;
    }
    if ((keyfileAction === 'enable' || keyfileAction === 'rotate') && !keyfileNewPath) {
      setKeyfileError(t('keyfile.error.newRequired'));
      return;
    }
    setKeyfileBusy(true);
    try {
      let result;
      if (keyfileAction === 'remove') {
        result = await window.electron.auth.removeKeyfile({
          currentMasterPassword: keyfilePassword,
          currentKeyfilePath: keyfileCurrentPath,
        });
      } else {
        result = await window.electron.auth.setKeyfile({
          currentMasterPassword: keyfilePassword,
          ...(keyfileAction === 'rotate' ? { currentKeyfilePath: keyfileCurrentPath } : {}),
          newKeyfilePath: keyfileNewPath,
        });
      }
      if (!result.success || !result.data) {
        setKeyfileError(result.error || t('keyfile.error.saveFailed'));
        return;
      }
      setKeyfileStatus(result.data);
      setKeyfileSuccess(
        keyfileAction === 'remove'
          ? t('keyfile.settings.removeSuccess')
          : keyfileAction === 'rotate'
            ? t('keyfile.settings.rotateSuccess')
            : t('keyfile.settings.enableSuccess'),
      );
      resetKeyfileFields();
      setKeyfileAction('none');
    } catch (err) {
      setKeyfileError(err instanceof Error ? err.message : t('keyfile.error.saveFailed'));
    } finally {
      setKeyfileBusy(false);
    }
  }, [keyfilePassword, keyfileAction, keyfileCurrentPath, keyfileNewPath, resetKeyfileFields, t]);

  const loadAuditEvents = useCallback(
    async (filter: AuditFilter, offset: number, append: boolean, isCancelled?: () => boolean) => {
      if (append) {
        setAuditLoadingMore(true);
      } else {
        setAuditLoading(true);
      }
      setAuditError('');
      try {
        const auditApi = window.electron?.audit;
        if (!auditApi) {
          if (!append) {
            setAuditEvents([]);
            setAuditTotal(0);
          }
          return;
        }
        const result = await auditApi.getEvents({
          ...getAuditFilterParams(filter),
          limit: AUDIT_PAGE_SIZE,
          offset,
        });
        if (isCancelled?.()) return;
        if (!result.success || !result.data) {
          setAuditError('settings.security.auditLog.loadError');
          if (!append) {
            setAuditEvents([]);
            setAuditTotal(0);
          }
          return;
        }
        const incoming = result.data.events;
        setAuditEvents((prev) => (append ? [...prev, ...incoming] : incoming));
        setAuditTotal(result.data?.total ?? incoming.length);
      } catch {
        if (isCancelled?.()) return;
        setAuditError('settings.security.auditLog.loadError');
      } finally {
        if (!isCancelled?.()) {
          if (append) {
            setAuditLoadingMore(false);
          } else {
            setAuditLoading(false);
          }
        }
      }
    },
    [],
  );

  useEffect(() => {
    if (activeSection !== 'security') return;
    let cancelled = false;
    setAuditEvents([]);
    setAuditTotal(0);
    void loadAuditEvents(auditFilter, 0, false, () => cancelled);
    return () => {
      cancelled = true;
    };
  }, [activeSection, auditFilter, loadAuditEvents]);

  const handleLoadMoreAudit = useCallback(() => {
    void loadAuditEvents(auditFilter, auditEvents.length, true);
  }, [auditFilter, auditEvents.length, loadAuditEvents]);

  const handleClearAuditLog = useCallback(async () => {
    setAuditError('');
    try {
      const result = await window.electron.audit.clear();
      if (!result?.success) {
        setAuditError('settings.security.auditLog.clearError');
        return;
      }
      setAuditEvents([]);
      setAuditTotal(0);
      await loadAuditEvents(auditFilter, 0, false);
    } catch {
      setAuditError('settings.security.auditLog.clearError');
    }
  }, [auditFilter, loadAuditEvents]);

  const normalizedAuditSearch = auditSearch.trim().toLowerCase();
  const visibleAuditEvents =
    normalizedAuditSearch.length > 0
      ? auditEvents.filter((event) => {
          const label = t(`settings.security.auditLog.events.${event.eventType}`);
          const metaText = event.metadata ? Object.values(event.metadata).join(' ') : '';
          return `${label} ${event.eventType} ${metaText} ${event.source} ${event.severity}`
            .toLowerCase()
            .includes(normalizedAuditSearch);
        })
      : auditEvents;
  const hasMoreAudit = auditEvents.length < auditTotal;

  const formatAuditMetadataParts = (event: SecurityAuditEvent): string[] => {
    const meta = event.metadata;
    if (!meta) return [];
    const parts: string[] = [];
    if (typeof meta.domain === 'string' && meta.domain.length > 0) {
      parts.push(meta.domain);
    }
    if (typeof meta.itemCount === 'number') {
      parts.push(t('settings.security.auditLog.meta.items', { count: meta.itemCount }));
    }
    if (typeof meta.skippedCount === 'number' && meta.skippedCount > 0) {
      parts.push(t('settings.security.auditLog.meta.skipped', { count: meta.skippedCount }));
    }
    if (typeof meta.failedAttempts === 'number') {
      parts.push(
        t('settings.security.auditLog.meta.failedAttempts', { count: meta.failedAttempts }),
      );
    }
    if (typeof meta.retryAfterMs === 'number' && meta.retryAfterMs > 0) {
      parts.push(
        t('settings.security.auditLog.meta.retryAfterSeconds', {
          seconds: Math.ceil(meta.retryAfterMs / 1000),
        }),
      );
    }
    const handled = new Set([
      'domain',
      'itemCount',
      'skippedCount',
      'failedAttempts',
      'retryAfterMs',
    ]);
    for (const [key, value] of Object.entries(meta)) {
      if (handled.has(key)) continue;
      parts.push(`${key}: ${String(value)}`);
    }
    return parts;
  };

  const handleGenerateRecoveryKey = useCallback(async () => {
    setRecoveryError('');
    if (!recoveryPassword) {
      setRecoveryError(t('auth.error.currentPasswordRequired'));
      return;
    }
    setIsGeneratingRecovery(true);
    try {
      const result = await window.electron.auth.generateRecoveryKey(recoveryPassword);
      setRecoveryPassword('');
      if (!result.success || !result.data) {
        setRecoveryError(result.error || t('recoveryKit.settings.generateFailed'));
        return;
      }
      setGeneratedKit(result.data);
      setShowRecoveryKitModal(true);
    } catch (err) {
      setRecoveryPassword('');
      setRecoveryError(
        err instanceof Error ? err.message : t('recoveryKit.settings.generateFailed'),
      );
    } finally {
      setIsGeneratingRecovery(false);
    }
  }, [recoveryPassword, t]);

  const handleExportBackup = useCallback(async () => {
    setShowExportDialog(true);
  }, []);

  const handleImportBackup = useCallback(async () => {
    setShowImportDialog(true);
  }, []);

  const handlePurgeTrash = useCallback(async () => {
    if (confirm(t('settings.security.purgeConfirm'))) {
      try {
        await window.electron.trash.empty();
      } catch {
        // Error handled silently
      }
    }
  }, [t]);

  const loadSnapshots = useCallback(async () => {
    try {
      const result = await window.electron.backup.listSnapshots();
      if (result.success && result.data) {
        setSnapshots(result.data);
      }
    } catch {
      // Keep previously loaded snapshots on failure.
    }
  }, []);

  useEffect(() => {
    if (activeSection === 'data') {
      void loadSnapshots();
    }
  }, [activeSection, loadSnapshots]);

  const handleCreateSnapshot = useCallback(async () => {
    setSnapshotError('');
    setIsCreatingSnapshot(true);
    try {
      const result = await window.electron.backup.createNow();
      if (!result.success) {
        setSnapshotError(result.error || t('settings.autoBackup.backupFailed'));
        return;
      }
      await loadSnapshots();
    } catch {
      setSnapshotError(t('settings.autoBackup.backupFailed'));
    } finally {
      setIsCreatingSnapshot(false);
    }
  }, [loadSnapshots, t]);

  const handleSelectBackupFolder = useCallback(async () => {
    try {
      const result = await window.electron.backup.selectDirectory();
      if (result.success && result.data?.directoryPath) {
        await updateSetting('autoBackupDir', result.data.directoryPath);
        await loadSnapshots();
      }
    } catch {
      setSnapshotError(t('settings.autoBackup.backupFailed'));
    }
  }, [loadSnapshots, t, updateSetting]);

  const handleConfirmDeleteSnapshot = useCallback(
    async (filePath: string) => {
      setSnapshotError('');
      try {
        const result = await window.electron.backup.deleteSnapshot(filePath);
        if (!result.success) {
          setSnapshotError(result.error || t('settings.autoBackup.deleteFailed'));
          return;
        }
        await loadSnapshots();
      } catch {
        setSnapshotError(t('settings.autoBackup.deleteFailed'));
      }
    },
    [loadSnapshots, t],
  );

  const handleRestoreSnapshot = useCallback((snapshot: AutoBackupSnapshotInfo) => {
    setSnapshotError('');
    setRestoreTarget(snapshot);
  }, []);

  const handleRevealSnapshot = useCallback(
    async (filePath: string) => {
      setSnapshotError('');
      try {
        const result = await window.electron.backup.revealSnapshot(filePath);
        if (!result.success) {
          setSnapshotError(result.error || t('settings.autoBackup.openFolderFailed'));
        }
      } catch {
        setSnapshotError(t('settings.autoBackup.openFolderFailed'));
      }
    },
    [t],
  );

  const handleSnapshotRestored = useCallback(
    (result: SnapshotRestoreResult) => {
      setSnapshotError('');
      if (result.mode === 'new_vault') {
        showSuccess(t('settings.autoBackup.restore.successNewVault', { name: result.vaultName }));
        void loadSnapshots();
        void loadVaults()
          .then(() => {
            refreshActiveVaultName();
          })
          .catch(() => {
            // Keep the previous vault list on failure.
          });
      }
      // overwrite_active: the main process locks the vault and emits
      // AUTH_LOCKED, so the lock screen transition proceeds without extra UI.
    },
    [loadSnapshots, loadVaults, refreshActiveVaultName, showSuccess, t],
  );

  const loadShortcutBindings = useCallback(async () => {
    try {
      const result = (await window.electron.shortcuts.getBindings()) as unknown as {
        data?: Record<string, string>;
      } & Record<string, string>;
      const bindings = result?.data ?? result;
      if (bindings && typeof bindings === 'object') {
        setShortcutBindings(bindings);
      }
    } catch {
      // Keep previously loaded bindings (or empty state) on failure.
    }
  }, []);

  useEffect(() => {
    if (activeSection === 'shortcuts') {
      void loadShortcutBindings();
    }
  }, [activeSection, loadShortcutBindings]);

  const handleSaveShortcut = useCallback(
    async (
      action: ShortcutActionKey,
      accelerator: string,
    ): Promise<{ valid: boolean; error?: string }> => {
      try {
        const result = await window.electron.shortcuts.updateBinding(action, accelerator);
        if (result.valid) {
          await loadShortcutBindings();
          return { valid: true };
        }
        return {
          valid: false,
          error: result.error ?? t('settings.shortcuts.error.updateFailed'),
        };
      } catch {
        return { valid: false, error: t('settings.shortcuts.error.updateFailed') };
      }
    },
    [loadShortcutBindings, t],
  );

  const handleResetShortcuts = useCallback(async () => {
    try {
      await window.electron.shortcuts.resetDefaults();
      await loadShortcutBindings();
    } catch {
      // Error handled silently; bindings UI keeps the last known state.
    }
  }, [loadShortcutBindings]);

  const sections = [
    {
      id: 'general',
      label: t('settings.section.general'),
      icon: 'M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z',
    },
    {
      id: 'security',
      label: t('settings.section.security'),
      icon: 'M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z',
    },
    {
      id: 'shortcuts',
      label: t('settings.section.shortcuts'),
      icon: 'M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z',
    },
    {
      id: 'passwordDefaults',
      label: t('settings.section.passwordDefaults'),
      icon: 'M15 7a2 2 0 012 2m4 0a6 6 0 01-7.743 5.743L11 17H9v2H7v2H4a1 1 0 01-1-1v-2.586a1 1 0 01.293-.707l5.964-5.964A6 6 0 1121 9z',
    },
    {
      id: 'extension',
      label: 'Extension',
      icon: 'M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1',
    },
    {
      id: 'data',
      label: t('settings.section.data'),
      icon: 'M4 7v10c0 2.21 3.582 4 8 4s8-1.79 8-4V7M4 7c0 2.21 3.582 4 8 4s8-1.79 8-4M4 7c0-2.21 3.582-4 8-4s8 1.79 8 4',
    },
    {
      id: 'about',
      label: t('settings.section.about'),
      icon: 'M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z',
    },
  ];

  return (
    <div className="flex h-full">
      {/* Settings sidebar */}
      <nav className="w-48 shrink-0 space-y-0.5 border-r border-surface-200 bg-white p-2 dark:border-surface-700 dark:bg-surface-850">
        {sections.map((section) => (
          <button
            key={section.id}
            onClick={() => setActiveSection(section.id)}
            className={`flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm font-medium transition-colors ${
              activeSection === section.id
                ? 'bg-accent-100 text-accent-700 dark:bg-accent-900/30 dark:text-accent-300'
                : 'text-surface-600 hover:bg-surface-100 dark:text-surface-400 dark:hover:bg-surface-800'
            }`}
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              className="h-4 w-4 shrink-0"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path strokeLinecap="round" strokeLinejoin="round" d={section.icon} />
            </svg>
            {section.label}
          </button>
        ))}
      </nav>

      {/* Content */}
      <div className="notion-scrollbar flex-1 overflow-y-auto">
        <div className="mx-auto max-w-2xl space-y-8 px-8 py-8">
          {/* General */}
          {activeSection === 'general' && (
            <section>
              <h2 className="mb-6 text-lg font-semibold text-surface-900 dark:text-surface-50">
                {t('settings.general.heading')}
              </h2>

              {/* Theme */}
              <div className="space-y-3">
                <label className="text-sm font-medium text-surface-700 dark:text-surface-300">
                  {t('settings.general.theme')}
                </label>
                <div className="flex gap-2">
                  {(['light', 'dark', 'system'] as ThemeOption[]).map((theme) => (
                    <button
                      key={theme}
                      onClick={() => handleThemeChange(theme)}
                      className={`flex items-center gap-2 rounded-lg border px-4 py-2.5 text-sm font-medium transition-all ${
                        settings.theme === theme
                          ? 'border-accent-400 bg-accent-50 text-accent-700 ring-1 ring-accent-400 dark:bg-accent-900/20 dark:text-accent-300'
                          : 'border-surface-200 text-surface-600 hover:border-surface-300 dark:border-surface-700 dark:text-surface-400 dark:hover:border-surface-600'
                      }`}
                    >
                      {theme === 'light' && (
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
                            d="M12 3v1m0 16v1m9-9h-1M4 12H3m15.364 6.364l-.707-.707M6.343 6.343l-.707-.707m12.728 0l-.707.707M6.343 17.657l-.707.707M16 12a4 4 0 11-8 0 4 4 0 018 0z"
                          />
                        </svg>
                      )}
                      {theme === 'dark' && (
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
                            d="M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z"
                          />
                        </svg>
                      )}
                      {theme === 'system' && (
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
                            d="M9.75 17L9 20l-1 1h8l-1-1-.75-3M3 13h18M5 17h14a2 2 0 002-2V5a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z"
                          />
                        </svg>
                      )}
                      <span className="capitalize">{theme}</span>
                    </button>
                  ))}
                </div>
              </div>

              {/* Language */}
              <div className="mt-6 space-y-3">
                <label className="text-sm font-medium text-surface-700 dark:text-surface-300">
                  {t('settings.general.language')}
                </label>
                <div className="flex gap-2">
                  {(
                    [
                      { value: 'en', labelKey: 'settings.language.en' },
                      { value: 'id', labelKey: 'settings.language.id' },
                    ] as const
                  ).map((option) => (
                    <button
                      key={option.value}
                      onClick={() => void handleLocaleChange(option.value)}
                      className={`rounded-lg border px-4 py-2.5 text-sm font-medium transition-all ${
                        locale === option.value
                          ? 'border-accent-400 bg-accent-50 text-accent-700 ring-1 ring-accent-400 dark:bg-accent-900/20 dark:text-accent-300'
                          : 'border-surface-200 text-surface-600 hover:border-surface-300 dark:border-surface-700 dark:text-surface-400 dark:hover:border-surface-600'
                      }`}
                    >
                      {t(option.labelKey)}
                    </button>
                  ))}
                </div>
              </div>

              {/* Auto-lock timer */}
              <div className="mt-6 space-y-3">
                <label className="text-sm font-medium text-surface-700 dark:text-surface-300">
                  {t('settings.general.autoLock')}
                </label>
                <div className="flex flex-wrap gap-2">
                  {AUTO_LOCK_OPTIONS.map((option) => (
                    <button
                      key={option.value}
                      onClick={() => updateSetting('autoLockTime', option.value)}
                      className={`rounded-lg border px-3 py-2 text-sm font-medium transition-all ${
                        settings.autoLockTime === option.value
                          ? 'border-accent-400 bg-accent-50 text-accent-700 ring-1 ring-accent-400 dark:bg-accent-900/20 dark:text-accent-300'
                          : 'border-surface-200 text-surface-600 hover:border-surface-300 dark:border-surface-700 dark:text-surface-400 dark:hover:border-surface-600'
                      }`}
                    >
                      {t(option.labelKey)}
                    </button>
                  ))}
                </div>
              </div>

              {/* Deep search toggles */}
              <div className="mt-6 space-y-3">
                <label className="text-sm font-medium text-surface-700 dark:text-surface-300">
                  {t('settings.search.heading')}
                </label>
                <label className="flex cursor-pointer items-center gap-2 text-sm text-surface-700 dark:text-surface-300">
                  <input
                    type="checkbox"
                    checked={settings.searchIncludeNotes}
                    onChange={(e) => updateSetting('searchIncludeNotes', e.target.checked)}
                    className="h-4 w-4 rounded border-surface-300 accent-accent-500"
                  />
                  {t('settings.search.includeNotes')}
                </label>
                <p className="text-xs text-surface-400">{t('settings.search.includeNotesHint')}</p>
                <label className="flex cursor-pointer items-center gap-2 text-sm text-surface-700 dark:text-surface-300">
                  <input
                    type="checkbox"
                    checked={settings.searchIncludeCustomFields}
                    onChange={(e) => updateSetting('searchIncludeCustomFields', e.target.checked)}
                    className="h-4 w-4 rounded border-surface-300 accent-accent-500"
                  />
                  {t('settings.search.includeCustomFields')}
                </label>
                <p className="text-xs text-surface-400">
                  {t('settings.search.includeCustomFieldsHint')}
                </p>
              </div>

              {/* Local usage tracking (v0.16.0) */}
              <div className="mt-6 space-y-3">
                <label className="text-sm font-medium text-surface-700 dark:text-surface-300">
                  {t('settings.privacy.usageTracking.heading')}
                </label>
                <label className="flex cursor-pointer items-center gap-2 text-sm text-surface-700 dark:text-surface-300">
                  <input
                    type="checkbox"
                    checked={settings.trackItemUsage}
                    onChange={(e) => updateSetting('trackItemUsage', e.target.checked)}
                    className="h-4 w-4 rounded border-surface-300 accent-accent-500"
                  />
                  {t('settings.privacy.usageTracking.toggle')}
                </label>
                <p className="text-xs text-surface-400">
                  {t('settings.privacy.usageTracking.hint')}
                </p>
                <div className="flex items-center gap-3">
                  <label
                    htmlFor="dormant-account-days"
                    className="text-sm text-surface-700 dark:text-surface-300"
                  >
                    {t('settings.privacy.usageTracking.dormantDays')}
                  </label>
                  <select
                    id="dormant-account-days"
                    value={settings.dormantAccountDays}
                    onChange={(e) => updateSetting('dormantAccountDays', Number(e.target.value))}
                    className="notion-input h-8 w-auto text-sm"
                  >
                    {[90, 180, 365, 730, 1095].map((days) => (
                      <option key={days} value={days}>
                        {t('settings.privacy.usageTracking.dormantDaysOption', { days })}
                      </option>
                    ))}
                  </select>
                </div>
                <p className="text-xs text-surface-400">
                  {t('settings.privacy.usageTracking.dormantDaysHint')}
                </p>
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    className="notion-button-ghost h-8 text-xs"
                    onClick={() => setShowResetUsageConfirm(true)}
                  >
                    {t('settings.privacy.usageTracking.reset')}
                  </button>
                  {usageResetMessage && (
                    <span className="text-xs text-surface-500" role="status">
                      {usageResetMessage}
                    </span>
                  )}
                </div>
              </div>

              {/* Item revision history (v0.17.0) */}
              <div className="mt-6 space-y-3">
                <label className="text-sm font-medium text-surface-700 dark:text-surface-300">
                  {t('settings.revisions.heading')}
                </label>
                <label className="flex cursor-pointer items-center gap-2 text-sm text-surface-700 dark:text-surface-300">
                  <input
                    type="checkbox"
                    checked={settings.itemRevisionsEnabled}
                    onChange={(e) => updateSetting('itemRevisionsEnabled', e.target.checked)}
                    className="h-4 w-4 rounded border-surface-300 accent-accent-500"
                  />
                  {t('settings.revisions.toggle')}
                </label>
                <p className="text-xs text-surface-400">{t('settings.revisions.hint')}</p>
              </div>

              {/* Desktop & Background (app-level, main-process owned) */}
              <div className="mt-6 space-y-3">
                <label className="text-sm font-medium text-surface-700 dark:text-surface-300">
                  {t('settings.desktop.heading')}
                </label>
                <label className="flex cursor-pointer items-center gap-2 text-sm text-surface-700 dark:text-surface-300">
                  <input
                    type="checkbox"
                    checked={lifecyclePrefs.closeToTray}
                    onChange={(e) => void handleLifecycleToggle('closeToTray', e.target.checked)}
                    className="h-4 w-4 rounded border-surface-300 accent-accent-500"
                  />
                  {t('settings.desktop.closeToTray')}
                </label>
                <p className="text-xs text-surface-400">{t('settings.desktop.closeToTrayDesc')}</p>
                <label className="mt-2 flex cursor-pointer items-center gap-2 text-sm text-surface-700 dark:text-surface-300">
                  <input
                    type="checkbox"
                    checked={lifecyclePrefs.launchAtStartup}
                    onChange={(e) =>
                      void handleLifecycleToggle('launchAtStartup', e.target.checked)
                    }
                    className="h-4 w-4 rounded border-surface-300 accent-accent-500"
                  />
                  {t('settings.desktop.launchAtStartup')}
                </label>
                <p className="text-xs text-surface-400">
                  {t('settings.desktop.launchAtStartupDesc')}
                </p>
                <label
                  className={`mt-2 flex items-center gap-2 text-sm text-surface-700 dark:text-surface-300 ${
                    lifecyclePrefs.launchAtStartup
                      ? 'cursor-pointer'
                      : 'cursor-not-allowed opacity-50'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={lifecyclePrefs.startMinimized}
                    disabled={!lifecyclePrefs.launchAtStartup}
                    onChange={(e) => void handleLifecycleToggle('startMinimized', e.target.checked)}
                    className="h-4 w-4 rounded border-surface-300 accent-accent-500"
                  />
                  {t('settings.desktop.startMinimized')}
                </label>
                <p className="text-xs text-surface-400">
                  {t('settings.desktop.startMinimizedDesc')}
                </p>
                {lifecycleError && <p className="text-xs text-danger-500">{lifecycleError}</p>}
              </div>
            </section>
          )}

          {/* Security */}
          {activeSection === 'security' && (
            <section>
              <h2 className="mb-6 text-lg font-semibold text-surface-900 dark:text-surface-50">
                {t('settings.security.heading')}
              </h2>

              {/* Change master password */}
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <label className="text-sm font-medium text-surface-700 dark:text-surface-300">
                    {t('settings.security.masterPassword')}
                  </label>
                  <button
                    className="notion-button-ghost h-8 text-xs"
                    onClick={() => {
                      setChangePasswordOpen(!changePasswordOpen);
                      setPasswordError('');
                      setPasswordSuccess('');
                      setOldPassword('');
                      setNewPassword('');
                      setConfirmPassword('');
                    }}
                  >
                    {changePasswordOpen
                      ? t('settings.security.cancel')
                      : t('settings.security.changePassword')}
                  </button>
                </div>

                {changePasswordOpen && (
                  <div className="space-y-3 rounded-lg border border-surface-200 bg-white p-4 dark:border-surface-700 dark:bg-surface-850">
                    <div>
                      <input
                        className="notion-input h-9"
                        type="password"
                        placeholder={t('settings.security.currentPassword')}
                        value={oldPassword}
                        onChange={(e) => setOldPassword(e.target.value)}
                        aria-invalid={!!passwordError || undefined}
                        aria-describedby={passwordError ? passwordErrorId : undefined}
                      />
                    </div>
                    <div>
                      <input
                        className="notion-input h-9"
                        type="password"
                        placeholder={t('settings.security.newPassword')}
                        value={newPassword}
                        onChange={(e) => setNewPassword(e.target.value)}
                        aria-invalid={!!passwordError || undefined}
                        aria-describedby={passwordError ? passwordErrorId : undefined}
                      />
                    </div>
                    <div>
                      <input
                        className="notion-input h-9"
                        type="password"
                        placeholder={t('settings.security.confirmNewPassword')}
                        value={confirmPassword}
                        onChange={(e) => setConfirmPassword(e.target.value)}
                        aria-invalid={!!passwordError || undefined}
                        aria-describedby={passwordError ? passwordErrorId : undefined}
                      />
                    </div>
                    <button
                      type="button"
                      className="notion-button-ghost h-8 text-xs"
                      onClick={handleGeneratePassphrase}
                    >
                      {t('auth.generatePassphrase')}
                    </button>
                    {passwordError && (
                      <p id={passwordErrorId} role="alert" className="text-xs text-danger-500">
                        {passwordError}
                      </p>
                    )}
                    {passwordSuccess && (
                      <p aria-live="polite" className="text-xs text-success-500">
                        {passwordSuccess}
                      </p>
                    )}
                    <button
                      className="notion-button-primary h-9 text-sm"
                      onClick={handleChangePassword}
                      disabled={isChangingPassword}
                    >
                      {isChangingPassword
                        ? t('settings.security.changing')
                        : t('settings.security.updatePassword')}
                    </button>
                  </div>
                )}

                <p className="text-xs text-surface-400 dark:text-surface-500">
                  {t('settings.security.reencryptNote')}
                </p>
              </div>

              {/* Emergency Recovery Kit */}
              <div className="mt-6 space-y-3">
                <label className="text-sm font-medium text-surface-700 dark:text-surface-300">
                  {t('recoveryKit.settings.heading')}
                </label>
                <p className="text-xs text-surface-400 dark:text-surface-500">
                  {t('recoveryKit.settings.description')}
                </p>
                {recoveryInfo?.hasRecoveryKey ? (
                  <div className="space-y-1 text-xs text-surface-500 dark:text-surface-400">
                    <p>
                      {t('recoveryKit.settings.keyHint', {
                        keyHint: recoveryInfo.keyHint ?? '',
                      })}
                    </p>
                    {recoveryInfo.createdAt !== null && (
                      <p>
                        {t('recoveryKit.settings.createdAt', {
                          date: new Date(recoveryInfo.createdAt).toLocaleString(),
                        })}
                      </p>
                    )}
                  </div>
                ) : (
                  <p className="text-xs text-surface-400 dark:text-surface-500">
                    {t('recoveryKit.settings.none')}
                  </p>
                )}
                <div className="space-y-3 rounded-lg border border-surface-200 bg-white p-4 dark:border-surface-700 dark:bg-surface-850">
                  <input
                    className="notion-input h-9"
                    type="password"
                    placeholder={t('settings.security.currentPassword')}
                    value={recoveryPassword}
                    onChange={(e) => setRecoveryPassword(e.target.value)}
                    aria-invalid={!!recoveryError || undefined}
                    aria-describedby={recoveryError ? recoveryErrorId : undefined}
                    autoComplete="off"
                  />
                  {recoveryError && (
                    <p id={recoveryErrorId} role="alert" className="text-xs text-danger-500">
                      {recoveryError}
                    </p>
                  )}
                  <button
                    className="notion-button-primary h-9 text-sm"
                    onClick={handleGenerateRecoveryKey}
                    disabled={isGeneratingRecovery || !recoveryPassword}
                  >
                    {isGeneratingRecovery
                      ? t('recoveryKit.settings.generating')
                      : recoveryInfo?.hasRecoveryKey
                        ? t('recoveryKit.settings.rotate')
                        : t('recoveryKit.settings.generate')}
                  </button>
                </div>
              </div>

              {/* Keyfile Protection (2FA at Rest) */}
              <div className="mt-6 space-y-3">
                <label className="text-sm font-medium text-surface-700 dark:text-surface-300">
                  {t('keyfile.settings.heading')}
                </label>
                <p className="text-xs text-surface-400 dark:text-surface-500">
                  {t('keyfile.settings.description')}
                </p>
                <div className="space-y-1 text-xs text-surface-500 dark:text-surface-400">
                  {keyfileStatus.enabled ? (
                    <>
                      <p className="font-medium text-success-600 dark:text-success-400">
                        {t('keyfile.settings.enabled')}
                      </p>
                      {keyfileStatus.fingerprint && (
                        <p className="font-mono">
                          {t('keyfile.fingerprint', { fingerprint: keyfileStatus.fingerprint })}
                        </p>
                      )}
                    </>
                  ) : (
                    <p>{t('keyfile.settings.disabled')}</p>
                  )}
                  {keyfileSuccess && (
                    <p aria-live="polite" className="text-success-500">
                      {keyfileSuccess}
                    </p>
                  )}
                </div>

                {keyfileAction === 'none' ? (
                  <div className="flex flex-wrap gap-2">
                    {keyfileStatus.enabled ? (
                      <>
                        <button
                          type="button"
                          className="notion-button-ghost h-8 text-xs"
                          onClick={() => beginKeyfileAction('rotate')}
                        >
                          {t('keyfile.settings.rotate')}
                        </button>
                        <button
                          type="button"
                          className="notion-button-ghost h-8 text-xs"
                          onClick={() => beginKeyfileAction('remove')}
                        >
                          {t('keyfile.settings.remove')}
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="notion-button-primary h-8 text-xs"
                        onClick={() => beginKeyfileAction('enable')}
                      >
                        {t('keyfile.settings.enable')}
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="space-y-3 rounded-lg border border-surface-200 bg-white p-4 dark:border-surface-700 dark:bg-surface-850">
                    <p className="rounded-md border border-amber-400/40 bg-amber-50 px-3 py-2 text-xs text-amber-700 dark:bg-amber-500/10 dark:text-amber-300">
                      {t('keyfile.settings.recoveryWarning')}
                    </p>
                    <input
                      className="notion-input h-9"
                      type="password"
                      placeholder={t('settings.security.currentPassword')}
                      value={keyfilePassword}
                      onChange={(e) => setKeyfilePassword(e.target.value)}
                      aria-invalid={!!keyfileError || undefined}
                      aria-describedby={keyfileError ? keyfileErrorId : undefined}
                      autoComplete="off"
                    />

                    {(keyfileAction === 'rotate' || keyfileAction === 'remove') && (
                      <div className="space-y-1.5">
                        <span className="block text-xs font-medium text-surface-600 dark:text-surface-300">
                          {t('keyfile.settings.currentKeyfile')}
                        </span>
                        <div className="flex items-center gap-2">
                          <p
                            className="min-w-0 flex-1 truncate text-xs text-surface-600 dark:text-surface-300"
                            title={keyfileCurrentPath || undefined}
                          >
                            {keyfileCurrentName || t('keyfile.settings.noFileSelected')}
                          </p>
                          <button
                            type="button"
                            className="notion-button-ghost h-8 shrink-0 text-xs"
                            onClick={() => void pickKeyfileFile('current')}
                            disabled={keyfileBusy}
                          >
                            {t('keyfile.settings.browse')}
                          </button>
                        </div>
                      </div>
                    )}

                    {(keyfileAction === 'enable' || keyfileAction === 'rotate') && (
                      <div className="space-y-1.5">
                        <span className="block text-xs font-medium text-surface-600 dark:text-surface-300">
                          {t('keyfile.settings.newKeyfile')}
                        </span>
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            className="notion-button-ghost h-8 text-xs"
                            onClick={() => void generateNewKeyfile()}
                            disabled={keyfileBusy}
                          >
                            {t('keyfile.settings.generate')}
                          </button>
                          <button
                            type="button"
                            className="notion-button-ghost h-8 text-xs"
                            onClick={() => void pickKeyfileFile('new')}
                            disabled={keyfileBusy}
                          >
                            {t('keyfile.settings.chooseExisting')}
                          </button>
                        </div>
                        {keyfileNewPath && (
                          <div className="space-y-0.5">
                            <p
                              className="truncate text-xs text-surface-600 dark:text-surface-300"
                              title={keyfileNewPath}
                            >
                              {keyfileNewName}
                            </p>
                            {keyfileNewFingerprint && (
                              <p className="font-mono text-[11px] text-surface-500 dark:text-surface-400">
                                {t('keyfile.fingerprint', { fingerprint: keyfileNewFingerprint })}
                              </p>
                            )}
                          </div>
                        )}
                      </div>
                    )}

                    {keyfileError && (
                      <p id={keyfileErrorId} role="alert" className="text-xs text-danger-500">
                        {keyfileError}
                      </p>
                    )}

                    <div className="flex gap-2">
                      <button
                        type="button"
                        className="notion-button-ghost h-9 flex-1 text-sm"
                        onClick={cancelKeyfileAction}
                        disabled={keyfileBusy}
                      >
                        {t('settings.security.cancel')}
                      </button>
                      <button
                        type="button"
                        className="notion-button-primary h-9 flex-1 text-sm"
                        onClick={() => void handleKeyfileSubmit()}
                        disabled={keyfileBusy || !keyfilePassword}
                      >
                        {keyfileBusy
                          ? t('keyfile.settings.saving')
                          : keyfileAction === 'remove'
                            ? t('keyfile.settings.confirmRemove')
                            : keyfileAction === 'rotate'
                              ? t('keyfile.settings.confirmRotate')
                              : t('keyfile.settings.confirmEnable')}
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Trash auto-purge */}
              <div className="mt-6 space-y-3">
                <label className="text-sm font-medium text-surface-700 dark:text-surface-300">
                  {t('settings.security.autoPurge')}
                </label>
                <select
                  className="notion-input h-9 w-48"
                  value={settings.trashAutoPurgeDays}
                  onChange={(e) => updateSetting('trashAutoPurgeDays', Number(e.target.value))}
                >
                  <option value={1}>1 day</option>
                  <option value={7}>7 days</option>
                  <option value={30}>30 days</option>
                  <option value={90}>90 days</option>
                  <option value={0}>Never</option>
                </select>
              </div>

              {/* Password health: old password threshold */}
              <div className="mt-6 space-y-3">
                <label className="text-sm font-medium text-surface-700 dark:text-surface-300">
                  {t('settings.security.flagOutdated')}
                </label>
                <p className="text-xs text-surface-400 dark:text-surface-500">
                  {t('settings.security.flagOutdatedDesc')}
                </p>
                <select
                  className="notion-input h-9 w-48"
                  value={settings.passwordHealthOldDays}
                  onChange={(e) => updateSetting('passwordHealthOldDays', Number(e.target.value))}
                >
                  <option value={30}>30 days</option>
                  <option value={60}>60 days</option>
                  <option value={90}>90 days</option>
                  <option value={180}>180 days</option>
                  <option value={365}>1 year</option>
                </select>
              </div>

              {/* Clipboard auto-clear */}
              <div className="mt-6 space-y-3">
                <label className="text-sm font-medium text-surface-700 dark:text-surface-300">
                  {t('settings.security.clipboardAutoClear')}
                </label>
                <p className="text-xs text-surface-400 dark:text-surface-500">
                  {t('settings.security.clipboardAutoClearDesc')}
                </p>
                <select
                  className="notion-input h-9 w-48"
                  value={settings.clipboardAutoClearSeconds}
                  onChange={(e) =>
                    updateSetting('clipboardAutoClearSeconds', Number(e.target.value))
                  }
                >
                  {[...CLIPBOARD_DEFAULTS.VALID_OPTIONS]
                    .filter((value) => value > 0)
                    .sort((a, b) => a - b)
                    .concat(0)
                    .map((value) => (
                      <option key={value} value={value}>
                        {value === 0
                          ? t('settings.security.clipboardAutoClear.never')
                          : value === 120
                            ? '2 min'
                            : `${value}s`}
                      </option>
                    ))}
                </select>
              </div>

              {/* OTP Screen Privacy */}
              <div className="mt-6 space-y-3">
                <label className="flex cursor-pointer items-center gap-3">
                  <div
                    className={`flex h-5 w-5 items-center justify-center rounded border-2 transition-colors ${
                      settings.otpPrivacyMode
                        ? 'border-accent-500 bg-accent-500'
                        : 'border-surface-300 dark:border-surface-600'
                    }`}
                    onClick={() => updateSetting('otpPrivacyMode', !settings.otpPrivacyMode)}
                    role="checkbox"
                    aria-checked={settings.otpPrivacyMode}
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        updateSetting('otpPrivacyMode', !settings.otpPrivacyMode);
                      }
                    }}
                  >
                    {settings.otpPrivacyMode && (
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        className="h-3.5 w-3.5 text-white"
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                        strokeWidth={3}
                      >
                        <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                      </svg>
                    )}
                  </div>
                  <span className="text-sm font-medium text-surface-700 dark:text-surface-300">
                    {t('settings.security.otpPrivacyMode')}
                  </span>
                </label>
                <p className="text-xs text-surface-400 dark:text-surface-500">
                  {t('settings.security.otpPrivacyModeDesc')}
                </p>
              </div>

              {/* Content protection */}
              <div className="mt-6 space-y-1">
                <label className="flex cursor-pointer items-center gap-2 text-sm text-surface-700 dark:text-surface-300">
                  <input
                    type="checkbox"
                    checked={lifecyclePrefs.contentProtection}
                    onChange={(e) =>
                      void handleLifecycleToggle('contentProtection', e.target.checked)
                    }
                    className="h-4 w-4 rounded border-surface-300 accent-accent-500"
                  />
                  <span className="text-sm font-medium">
                    {t('settings.security.contentProtection.label')}
                  </span>
                </label>
                <p className="text-xs text-surface-400 dark:text-surface-500">
                  {t('settings.security.contentProtection.description')}
                </p>
                <p className="text-xs text-surface-400 dark:text-surface-500">
                  {t('settings.security.contentProtection.platformNote')}
                </p>
                {lifecycleError && <p className="text-xs text-danger-500">{lifecycleError}</p>}
              </div>

              {/* Concealed clipboard (v0.15.0): block OS clipboard history & cloud sync */}
              <div className="mt-6 space-y-1">
                <label className="flex cursor-pointer items-center gap-2 text-sm text-surface-700 dark:text-surface-300">
                  <input
                    type="checkbox"
                    checked={lifecyclePrefs.concealClipboard}
                    onChange={(e) =>
                      void handleLifecycleToggle('concealClipboard', e.target.checked)
                    }
                    className="h-4 w-4 rounded border-surface-300 accent-accent-500"
                  />
                  <span className="text-sm font-medium">
                    {t('settings.security.concealClipboard.label')}
                  </span>
                </label>
                <p className="text-xs text-surface-400 dark:text-surface-500">
                  {t('settings.security.concealClipboard.description')}
                </p>
              </div>

              {/* Trusted Browsers (v0.13.0 extension pairing) */}
              <div className="mt-8 rounded-lg border border-surface-200 p-4 dark:border-surface-700">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-semibold text-surface-900 dark:text-surface-50">
                      {t('settings.security.trustedBrowsers.title')}
                    </h3>
                    <p className="mt-1 text-xs text-surface-400 dark:text-surface-500">
                      {t('settings.security.trustedBrowsers.description')}
                    </p>
                  </div>
                  <button
                    type="button"
                    className="notion-button-ghost h-8 text-xs"
                    onClick={() => void loadTrustedClients()}
                    disabled={trustedLoading}
                  >
                    {t('settings.security.trustedBrowsers.refresh')}
                  </button>
                </div>

                {trustedError && (
                  <p className="mt-2 text-xs text-danger-500" role="alert">
                    {trustedError}
                  </p>
                )}

                <div className="mt-3">
                  {trustedLoading && trustedClients.length === 0 ? (
                    <p className="py-4 text-center text-xs text-surface-400 dark:text-surface-500">
                      {t('settings.security.trustedBrowsers.loading')}
                    </p>
                  ) : trustedClients.length === 0 ? (
                    <p className="py-4 text-center text-xs text-surface-400 dark:text-surface-500">
                      {t('settings.security.trustedBrowsers.empty')}
                    </p>
                  ) : (
                    <ul className="divide-y divide-surface-200 dark:divide-surface-700">
                      {trustedClients.map((client) => (
                        <li
                          key={client.clientId}
                          className="flex items-start justify-between gap-3 py-2.5"
                        >
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="truncate text-sm font-medium text-surface-900 dark:text-surface-50">
                                {client.label}
                              </span>
                              <span className="rounded bg-surface-100 px-1.5 py-0.5 text-[10px] font-medium text-surface-600 dark:bg-surface-800 dark:text-surface-300">
                                {t(`extension.pairing.browser.${client.browser}`)}
                              </span>
                            </div>
                            <p className="mt-0.5 font-mono text-[11px] text-surface-500 dark:text-surface-400">
                              {t('settings.security.trustedBrowsers.fingerprint', {
                                fingerprint: client.keyFingerprint,
                              })}
                            </p>
                            <p className="text-[11px] text-surface-400 dark:text-surface-500">
                              {t('settings.security.trustedBrowsers.lastSeen', {
                                date: formatAuditFullDate(client.lastSeenAt, locale),
                              })}
                            </p>
                          </div>
                          <button
                            type="button"
                            className="notion-button-ghost hover:text-danger-700 h-8 shrink-0 text-xs text-danger-600 dark:text-danger-400"
                            onClick={() => setTrustedRevokeTarget(client)}
                            disabled={trustedBusyId === client.clientId}
                          >
                            {t('settings.security.trustedBrowsers.revoke')}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>

              {/* Security Activity Log */}
              <div className="mt-8 rounded-lg border border-surface-200 p-4 dark:border-surface-700">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-semibold text-surface-900 dark:text-surface-50">
                      {t('settings.security.auditLog.title')}
                    </h3>
                    <p className="mt-1 text-xs text-surface-400 dark:text-surface-500">
                      {t('settings.security.auditLog.description')}
                    </p>
                  </div>
                  <button
                    type="button"
                    className="notion-button-ghost h-8 text-xs"
                    onClick={() => setShowClearAuditConfirm(true)}
                    disabled={auditLoading || auditTotal === 0}
                  >
                    {t('settings.security.auditLog.clearLog')}
                  </button>
                </div>

                <div className="mt-4 flex flex-wrap items-center gap-2">
                  {AUDIT_FILTERS.map((filter) => (
                    <button
                      key={filter}
                      type="button"
                      onClick={() => setAuditFilter(filter)}
                      aria-pressed={auditFilter === filter}
                      className={`rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                        auditFilter === filter
                          ? 'bg-accent-500 text-white'
                          : 'bg-surface-100 text-surface-600 hover:bg-surface-200 dark:bg-surface-800 dark:text-surface-300 dark:hover:bg-surface-700'
                      }`}
                    >
                      {t(`settings.security.auditLog.filter.${filter}`)}
                    </button>
                  ))}
                  <input
                    type="text"
                    value={auditSearch}
                    onChange={(e) => setAuditSearch(e.target.value)}
                    placeholder={t('settings.security.auditLog.searchPlaceholder')}
                    aria-label={t('settings.security.auditLog.searchPlaceholder')}
                    className="notion-input h-8 max-w-xs flex-1 text-xs"
                  />
                </div>

                {auditError && (
                  <p role="alert" className="mt-3 text-xs text-danger-500">
                    {t(auditError)}
                  </p>
                )}

                <div className="mt-3 space-y-2">
                  {auditLoading && auditEvents.length === 0 ? (
                    <p className="text-xs text-surface-400 dark:text-surface-500">
                      {t('settings.security.auditLog.loading')}
                    </p>
                  ) : visibleAuditEvents.length === 0 ? (
                    <p className="text-xs text-surface-400 dark:text-surface-500">
                      {auditEvents.length === 0
                        ? t('settings.security.auditLog.empty')
                        : t('settings.security.auditLog.noResults')}
                    </p>
                  ) : (
                    visibleAuditEvents.map((event) => {
                      const summaryKey = `settings.security.auditLog.events.${event.eventType}`;
                      const translatedSummary = t(summaryKey);
                      const summary =
                        translatedSummary === event.eventType ? event.summary : translatedSummary;
                      const metaParts = formatAuditMetadataParts(event);
                      return (
                        <div
                          key={event.id}
                          className="rounded-md bg-surface-50 p-3 dark:bg-surface-800/60"
                        >
                          <div className="flex flex-wrap items-center gap-2">
                            <span
                              className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${AUDIT_SEVERITY_BADGE_CLASSES[event.severity]}`}
                            >
                              {t(`settings.security.auditLog.severity.${event.severity}`)}
                            </span>
                            <span
                              className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${AUDIT_SOURCE_BADGE_CLASSES[event.source]}`}
                            >
                              {t(`settings.security.auditLog.source.${event.source}`)}
                            </span>
                            <span className="text-sm font-medium text-surface-800 dark:text-surface-100">
                              {summary}
                            </span>
                            <time
                              className="ml-auto text-xs text-surface-400 dark:text-surface-500"
                              dateTime={new Date(event.createdAt).toISOString()}
                              title={formatAuditFullDate(event.createdAt, locale)}
                            >
                              {formatAuditRelativeTime(event.createdAt, locale)}
                            </time>
                          </div>
                          {metaParts.length > 0 && (
                            <p className="mt-1 text-xs text-surface-500 dark:text-surface-400">
                              {metaParts.join(' · ')}
                            </p>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>

                {auditEvents.length > 0 && (
                  <div className="mt-3 flex items-center justify-between gap-2">
                    <span className="text-xs text-surface-400 dark:text-surface-500">
                      {t('settings.security.auditLog.count', {
                        shown: visibleAuditEvents.length,
                        total: auditTotal,
                      })}
                    </span>
                    {hasMoreAudit && (
                      <button
                        type="button"
                        className="notion-button-ghost h-8 text-xs"
                        onClick={handleLoadMoreAudit}
                        disabled={auditLoadingMore}
                      >
                        {auditLoadingMore
                          ? t('settings.security.auditLog.loading')
                          : t('settings.security.auditLog.loadMore')}
                      </button>
                    )}
                  </div>
                )}
              </div>
            </section>
          )}

          {/* Shortcuts */}
          {activeSection === 'shortcuts' && (
            <section>
              <div className="mb-6 flex items-center justify-between">
                <h2 className="text-lg font-semibold text-surface-900 dark:text-surface-50">
                  {t('settings.shortcuts.heading')}
                </h2>
                <button className="notion-button-ghost h-8 text-xs" onClick={handleResetShortcuts}>
                  {t('settings.shortcuts.resetDefaults')}
                </button>
              </div>
              <p className="mb-6 text-sm text-surface-400 dark:text-surface-500">
                {t('settings.shortcuts.description')}
              </p>
              <div className="space-y-4">
                {SHORTCUT_ACTIONS.map((action) => (
                  <div key={action} className="flex items-center justify-between gap-4">
                    <span className="text-sm font-medium text-surface-700 dark:text-surface-300">
                      {t(`settings.shortcuts.actions.${action}`)}
                    </span>
                    <ShortcutRecorder
                      value={shortcutBindings?.[action] ?? '—'}
                      onSave={(accelerator) => handleSaveShortcut(action, accelerator)}
                    />
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Password Defaults */}
          {activeSection === 'passwordDefaults' && (
            <section>
              <h2 className="mb-6 text-lg font-semibold text-surface-900 dark:text-surface-50">
                {t('settings.passwordDefaults.heading')}
              </h2>

              <div className="space-y-5">
                {/* Length */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <label className="text-sm font-medium text-surface-700 dark:text-surface-300">
                      {t('settings.passwordDefaults.length')}
                    </label>
                    <span className="text-sm text-surface-500 dark:text-surface-400">
                      {settings.defaultPasswordLength}
                    </span>
                  </div>
                  <input
                    type="range"
                    min={4}
                    max={128}
                    value={settings.defaultPasswordLength}
                    onChange={(e) => updateSetting('defaultPasswordLength', Number(e.target.value))}
                    className="h-2 w-full cursor-pointer appearance-none rounded-full bg-surface-200 accent-accent-500 dark:bg-surface-700"
                  />
                  <div className="flex justify-between text-xs text-surface-400">
                    <span>4</span>
                    <span>128</span>
                  </div>
                </div>

                {/* Character sets */}
                <div className="space-y-3">
                  {[
                    {
                      key: 'defaultPasswordUppercase' as const,
                      labelKey: 'settings.passwordDefaults.uppercase',
                    },
                    {
                      key: 'defaultPasswordLowercase' as const,
                      labelKey: 'settings.passwordDefaults.lowercase',
                    },
                    {
                      key: 'defaultPasswordNumbers' as const,
                      labelKey: 'settings.passwordDefaults.numbers',
                    },
                    {
                      key: 'defaultPasswordSymbols' as const,
                      labelKey: 'settings.passwordDefaults.symbols',
                    },
                    {
                      key: 'defaultPasswordExcludeAmbiguous' as const,
                      labelKey: 'settings.passwordDefaults.excludeAmbiguous',
                    },
                  ].map(({ key, labelKey }) => (
                    <label key={key} className="flex cursor-pointer items-center gap-3">
                      <div
                        className={`flex h-5 w-5 items-center justify-center rounded border-2 transition-colors ${
                          settings[key]
                            ? 'border-accent-500 bg-accent-500'
                            : 'border-surface-300 dark:border-surface-600'
                        }`}
                        onClick={() => updateSetting(key, !settings[key])}
                      >
                        {settings[key] && (
                          <svg
                            xmlns="http://www.w3.org/2000/svg"
                            className="h-3.5 w-3.5 text-white"
                            fill="none"
                            viewBox="0 0 24 24"
                            stroke="currentColor"
                            strokeWidth={3}
                          >
                            <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                          </svg>
                        )}
                      </div>
                      <span className="select-none text-sm text-surface-700 dark:text-surface-300">
                        {t(labelKey)}
                      </span>
                    </label>
                  ))}
                </div>

                {/* Passphrase Defaults (Fase 4) */}
                <div className="space-y-4 border-t border-surface-200 pt-5 dark:border-surface-700">
                  <h3 className="text-sm font-medium text-surface-700 dark:text-surface-300">
                    {t('settings.passphraseDefaults.heading')}
                  </h3>
                  <div className="space-y-2">
                    <label className="text-sm font-medium text-surface-700 dark:text-surface-300">
                      {t('settings.passphraseDefaults.mode')}
                    </label>
                    <select
                      className="notion-input h-9"
                      value={settings.defaultGeneratorMode}
                      onChange={(e) =>
                        updateSetting('defaultGeneratorMode', e.target.value as GeneratorMode)
                      }
                      aria-label={t('settings.passphraseDefaults.mode')}
                    >
                      <option value="password">{t('generator.mode.password')}</option>
                      <option value="passphrase">{t('generator.mode.passphrase')}</option>
                    </select>
                  </div>
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <label className="text-sm font-medium text-surface-700 dark:text-surface-300">
                        {t('settings.passphraseDefaults.words')}
                      </label>
                      <span className="text-sm text-surface-500 dark:text-surface-400">
                        {settings.defaultPassphraseWords}
                      </span>
                    </div>
                    <input
                      type="range"
                      min={PASSPHRASE_DEFAULTS.MIN_WORDS}
                      max={PASSPHRASE_DEFAULTS.MAX_WORDS}
                      value={settings.defaultPassphraseWords}
                      onChange={(e) =>
                        updateSetting('defaultPassphraseWords', Number(e.target.value))
                      }
                      className="h-2 w-full cursor-pointer appearance-none rounded-full bg-surface-200 accent-accent-500 dark:bg-surface-700"
                    />
                    <div className="flex justify-between text-xs text-surface-400">
                      <span>{PASSPHRASE_DEFAULTS.MIN_WORDS}</span>
                      <span>{PASSPHRASE_DEFAULTS.MAX_WORDS}</span>
                    </div>
                  </div>
                  <div className="space-y-2">
                    <label className="text-sm font-medium text-surface-700 dark:text-surface-300">
                      {t('settings.passphraseDefaults.separator')}
                    </label>
                    <select
                      className="notion-input h-9"
                      value={settings.defaultPassphraseSeparator}
                      onChange={(e) =>
                        updateSetting(
                          'defaultPassphraseSeparator',
                          e.target.value as PassphraseSeparator,
                        )
                      }
                      aria-label={t('settings.passphraseDefaults.separator')}
                    >
                      {PASSPHRASE_DEFAULTS.VALID_SEPARATORS.map((separator) => (
                        <option key={separator === '' ? '(none)' : separator} value={separator}>
                          {separator === ' ' ? 'Space' : separator === '' ? '(none)' : separator}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="space-y-3">
                    {[
                      {
                        key: 'defaultPassphraseCapitalize' as const,
                        labelKey: 'settings.passphraseDefaults.capitalize',
                      },
                      {
                        key: 'defaultPassphraseIncludeNumber' as const,
                        labelKey: 'settings.passphraseDefaults.includeNumber',
                      },
                    ].map(({ key, labelKey }) => (
                      <label key={key} className="flex cursor-pointer items-center gap-3">
                        <div
                          className={`flex h-5 w-5 items-center justify-center rounded border-2 transition-colors ${
                            settings[key]
                              ? 'border-accent-500 bg-accent-500'
                              : 'border-surface-300 dark:border-surface-600'
                          }`}
                          onClick={() => updateSetting(key, !settings[key])}
                        >
                          {settings[key] && (
                            <svg
                              xmlns="http://www.w3.org/2000/svg"
                              className="h-3.5 w-3.5 text-white"
                              fill="none"
                              viewBox="0 0 24 24"
                              stroke="currentColor"
                              strokeWidth={3}
                            >
                              <path
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                d="M5 13l4 4L19 7"
                              />
                            </svg>
                          )}
                        </div>
                        <span className="select-none text-sm text-surface-700 dark:text-surface-300">
                          {t(labelKey)}
                        </span>
                      </label>
                    ))}
                  </div>
                </div>
              </div>
            </section>
          )}

          {/* Extension */}
          {activeSection === 'extension' && (
            <section>
              <h2 className="mb-6 text-lg font-semibold text-surface-900 dark:text-surface-50">
                Browser Extension
              </h2>

              <div className="space-y-5">
                {/* Enable/Disable integration */}
                <div className="rounded-lg border border-surface-200 p-4 dark:border-surface-700">
                  <div className="flex items-center justify-between">
                    <div>
                      <h3 className="text-sm font-medium text-surface-800 dark:text-surface-200">
                        Enable Extension Integration
                      </h3>
                      <p className="mt-0.5 text-xs text-surface-400">
                        Allow the desktop app to communicate with the SecurePass browser extension
                        for autofill and quick access.
                      </p>
                    </div>
                    <label className="relative inline-flex cursor-pointer items-center">
                      <input
                        type="checkbox"
                        checked={settings.extensionIntegrationEnabled}
                        onChange={(e) =>
                          updateSetting('extensionIntegrationEnabled', e.target.checked)
                        }
                        className="peer sr-only"
                      />
                      <div className="peer h-6 w-11 rounded-full bg-surface-300 after:absolute after:left-[2px] after:top-[2px] after:h-5 after:w-5 after:rounded-full after:bg-white after:transition-all after:content-[''] peer-checked:bg-accent-500 peer-checked:after:translate-x-full peer-focus:ring-2 peer-focus:ring-accent-300 dark:bg-surface-600" />
                    </label>
                  </div>
                </div>

                {/* Native Host Status */}
                {settings.extensionIntegrationEnabled && (
                  <div className="rounded-lg border border-surface-200 p-4 dark:border-surface-700">
                    <h3 className="mb-3 text-sm font-medium text-surface-800 dark:text-surface-200">
                      Native Messaging Host Status
                    </h3>
                    <div className="space-y-2">
                      {extStatus ? (
                        Object.entries(extStatus.browsers).map(([browser, info]) => (
                          <div key={browser} className="flex items-center justify-between">
                            <span className="text-sm capitalize text-surface-700 dark:text-surface-300">
                              {browser}
                            </span>
                            <span
                              className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${
                                info.registered
                                  ? 'bg-success-100 text-success-700 dark:bg-success-900/20'
                                  : 'bg-surface-100 text-surface-500 dark:bg-surface-800'
                              }`}
                            >
                              {info.registered ? (
                                <>
                                  <svg
                                    xmlns="http://www.w3.org/2000/svg"
                                    className="h-3 w-3"
                                    viewBox="0 0 20 20"
                                    fill="currentColor"
                                  >
                                    <path
                                      fillRule="evenodd"
                                      d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 adresinden 1.414 1.414L9 12.414l4.293-4.293z"
                                      clipRule="evenodd"
                                    />
                                  </svg>
                                  Installed
                                </>
                              ) : (
                                'Not installed'
                              )}
                            </span>
                          </div>
                        ))
                      ) : (
                        <p className="text-xs text-surface-400">Checking status...</p>
                      )}
                    </div>

                    <div className="mt-4 flex flex-wrap gap-2">
                      <button
                        onClick={async () => {
                          setInstallingHost(true);
                          await install();
                          setInstallingHost(false);
                        }}
                        disabled={installingHost || extLoading}
                        className="notion-button-primary h-8 text-xs disabled:opacity-50"
                      >
                        {installingHost ? 'Installing...' : 'Install Native Host'}
                      </button>

                      <button
                        onClick={async () => {
                          await openStore('chrome');
                        }}
                        className="notion-button-ghost h-8 text-xs"
                      >
                        Open Chrome Web Store
                      </button>

                      <button
                        onClick={async () => {
                          await openStore('firefox');
                        }}
                        className="notion-button-ghost h-8 text-xs"
                      >
                        Open Firefox Add-ons
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </section>
          )}

          {/* Data */}
          {activeSection === 'data' && (
            <section>
              <h2 className="mb-6 text-lg font-semibold text-surface-900 dark:text-surface-50">
                {t('settings.data.heading')}
              </h2>

              <div className="space-y-4">
                <div className="rounded-lg border border-surface-200 p-4 dark:border-surface-700">
                  <h3 className="mb-1 text-sm font-medium text-surface-800 dark:text-surface-200">
                    {t('settings.data.exportBackup')}
                  </h3>
                  <p className="mb-3 text-xs text-surface-400">{t('settings.data.exportDesc')}</p>
                  <button className="notion-button-ghost h-8 text-xs" onClick={handleExportBackup}>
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
                        d="M12 10v6m0 0l-3-3m3 3l3-3m2 8H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"
                      />
                    </svg>
                    {t('settings.data.exportButton')}
                  </button>
                </div>

                <div className="rounded-lg border border-surface-200 p-4 dark:border-surface-700">
                  <h3 className="mb-1 text-sm font-medium text-surface-800 dark:text-surface-200">
                    {t('settings.data.importBackup')}
                  </h3>
                  <p className="mb-3 text-xs text-surface-400">{t('settings.data.importDesc')}</p>
                  <button className="notion-button-ghost h-8 text-xs" onClick={handleImportBackup}>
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
                        d="M4 16v-4a1 1 0 011-1h4m6 0h4a1 1 0 011 1v4m-5-5l-3-3m0 0l3-3m-3 3h12"
                      />
                    </svg>
                    {t('settings.data.importButton')}
                  </button>
                </div>

                <div className="rounded-lg border border-surface-200 p-4 dark:border-surface-700">
                  <h3 className="mb-1 text-sm font-medium text-surface-800 dark:text-surface-200">
                    {t('settings.data.purgeTrash')}
                  </h3>
                  <p className="mb-3 text-xs text-surface-400">{t('settings.data.purgeDesc')}</p>
                  <button className="notion-button-danger h-8 text-xs" onClick={handlePurgeTrash}>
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
                        d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"
                      />
                    </svg>
                    {t('settings.data.purgeButton')}
                  </button>
                </div>

                {/* Auto-Backup */}
                <div className="rounded-lg border border-surface-200 p-4 dark:border-surface-700">
                  <h3 className="mb-1 text-sm font-medium text-surface-800 dark:text-surface-200">
                    {t('settings.autoBackup.heading')}
                  </h3>
                  <p className="mb-3 text-xs text-surface-400">
                    {t('settings.autoBackup.description')}
                  </p>

                  <label className="mb-3 flex cursor-pointer items-center gap-2 text-sm text-surface-700 dark:text-surface-300">
                    <input
                      type="checkbox"
                      checked={settings.autoBackupEnabled}
                      onChange={(e) => updateSetting('autoBackupEnabled', e.target.checked)}
                      className="h-4 w-4 rounded border-surface-300 accent-accent-500"
                    />
                    {t('settings.autoBackup.enabled')}
                  </label>

                  <div className="mb-3 grid grid-cols-2 gap-3">
                    <label className="block text-xs text-surface-500 dark:text-surface-400">
                      {t('settings.autoBackup.frequency')}
                      <select
                        value={settings.autoBackupFrequency}
                        onChange={(e) => updateSetting('autoBackupFrequency', e.target.value)}
                        className="notion-input mt-1 h-9 w-full text-sm"
                      >
                        <option value="on_lock">
                          {t('settings.autoBackup.frequency.on_lock')}
                        </option>
                        <option value="daily">{t('settings.autoBackup.frequency.daily')}</option>
                        <option value="weekly">{t('settings.autoBackup.frequency.weekly')}</option>
                      </select>
                    </label>
                    <label className="block text-xs text-surface-500 dark:text-surface-400">
                      {t('settings.autoBackup.maxSnapshots')}
                      <input
                        type="number"
                        min={AUTO_BACKUP_DEFAULTS.MIN_SNAPSHOTS}
                        max={AUTO_BACKUP_DEFAULTS.MAX_SNAPSHOTS_LIMIT}
                        value={settings.autoBackupMaxSnapshots}
                        onChange={(e) => {
                          const parsed = Number.parseInt(e.target.value, 10);
                          if (Number.isFinite(parsed)) {
                            updateSetting('autoBackupMaxSnapshots', parsed);
                          }
                        }}
                        className="notion-input mt-1 h-9 w-full text-sm"
                      />
                    </label>
                  </div>
                  <p className="mb-3 text-xs text-surface-400">
                    {t('settings.autoBackup.maxSnapshotsHint')}
                  </p>

                  <div className="mb-3 flex items-center gap-2">
                    <span className="text-xs text-surface-500 dark:text-surface-400">
                      {t('settings.autoBackup.folder')}:
                    </span>
                    <span className="truncate text-xs text-surface-700 dark:text-surface-300">
                      {settings.autoBackupDir || t('settings.autoBackup.folderDefault')}
                    </span>
                    <button
                      type="button"
                      className="notion-button-ghost h-8 shrink-0 text-xs"
                      onClick={handleSelectBackupFolder}
                    >
                      {t('settings.autoBackup.selectFolder')}
                    </button>
                  </div>

                  <button
                    type="button"
                    className="notion-button h-8 text-xs disabled:opacity-50"
                    disabled={isCreatingSnapshot}
                    onClick={handleCreateSnapshot}
                  >
                    {isCreatingSnapshot
                      ? t('settings.autoBackup.backingUp')
                      : t('settings.autoBackup.backupNow')}
                  </button>

                  {snapshotError && (
                    <p className="mt-2 text-xs text-danger-500" role="alert">
                      {snapshotError}
                    </p>
                  )}

                  <h4 className="mb-2 mt-4 text-xs font-medium text-surface-800 dark:text-surface-200">
                    {t('settings.autoBackup.snapshots')}
                  </h4>
                  {snapshots.length === 0 ? (
                    <p className="text-xs text-surface-400">
                      {t('settings.autoBackup.noSnapshots')}
                    </p>
                  ) : (
                    <ul className="space-y-2">
                      {snapshots.map((snapshot) => (
                        <li
                          key={snapshot.filePath}
                          className="flex items-center gap-2 rounded-md border border-surface-200 px-3 py-2 dark:border-surface-700"
                        >
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-xs font-medium text-surface-800 dark:text-surface-200">
                              {snapshot.fileName}
                            </p>
                            <p className="text-[11px] text-surface-400">
                              {new Date(snapshot.createdAt).toLocaleString()} ·{' '}
                              {t(`settings.autoBackup.trigger.${snapshot.trigger}`)} ·{' '}
                              {(snapshot.sizeBytes / 1024).toFixed(1)} KB ·{' '}
                              {t('settings.autoBackup.attachmentsCount', {
                                count: snapshot.attachmentCount,
                              })}
                            </p>
                          </div>
                          <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
                            <button
                              type="button"
                              className="notion-button-ghost h-7 text-xs"
                              onClick={() => void handleRevealSnapshot(snapshot.filePath)}
                            >
                              {t('settings.autoBackup.openFolder')}
                            </button>
                            <button
                              type="button"
                              className="notion-button-ghost h-7 text-xs"
                              onClick={() => handleRestoreSnapshot(snapshot)}
                            >
                              {t('settings.autoBackup.restore')}
                            </button>
                            <button
                              type="button"
                              className="notion-button-danger h-7 text-xs"
                              onClick={() => setDeleteSnapshotTarget(snapshot)}
                            >
                              {t('settings.autoBackup.deleteSnapshot')}
                            </button>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                {/* WebDAV Sync (Zero-Knowledge) */}
                <div className="rounded-lg border border-surface-200 p-4 dark:border-surface-700">
                  <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-sm font-medium text-surface-800 dark:text-surface-200">
                      {t('settings.sync.webdav.heading')}
                    </h3>
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ${WEBDAV_STATUS_BADGE_CLASSES[webDavStatus]}`}
                      role="status"
                    >
                      {t(`settings.sync.webdav.status.${webDavStatus}`)}
                    </span>
                  </div>
                  <p className="mb-3 text-xs text-surface-400">
                    {t('settings.sync.webdav.description')}
                  </p>
                  <p className="mb-3 text-[11px] text-surface-400">
                    {t('settings.sync.webdav.hints.zeroKnowledge')}
                  </p>
                  <p className="mb-3 text-xs text-surface-500 dark:text-surface-400">
                    {t('settings.sync.webdav.lastSynced')}:{' '}
                    {(webDavLastSyncedAt ?? webDavConfig?.lastSyncedAt)
                      ? new Date(
                          (webDavLastSyncedAt ?? webDavConfig?.lastSyncedAt) as number,
                        ).toLocaleString(getIntlLocale(locale))
                      : t('settings.sync.webdav.never')}
                  </p>
                  {webDavConfig?.pendingUpload && (
                    <p className="mb-3 text-xs text-amber-600 dark:text-amber-400" role="status">
                      {t('settings.sync.webdav.retry.pending')}
                      {webDavConfig.nextRetryAt
                        ? ` ${t('settings.sync.webdav.retry.nextRetry', {
                            time: new Date(webDavConfig.nextRetryAt).toLocaleTimeString(
                              getIntlLocale(locale),
                            ),
                          })}`
                        : ''}
                    </p>
                  )}
                  {(webDavLastError || webDavConfig?.lastError) && (
                    <p className="mb-3 text-xs text-danger-500" role="alert">
                      {webDavLastError || webDavConfig?.lastError}
                    </p>
                  )}

                  <div className="mb-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <label className="block text-xs text-surface-500 dark:text-surface-400">
                      {t('settings.sync.webdav.serverUrl')}
                      <input
                        type="url"
                        value={webDavServerUrl}
                        onChange={(e) => setWebDavServerUrl(e.target.value)}
                        placeholder={t('settings.sync.webdav.serverUrlPlaceholder')}
                        className="notion-input mt-1 h-9 w-full text-sm"
                        autoComplete="off"
                        spellCheck={false}
                      />
                    </label>
                    <label className="block text-xs text-surface-500 dark:text-surface-400">
                      {t('settings.sync.webdav.username')}
                      <input
                        type="text"
                        value={webDavUsername}
                        onChange={(e) => setWebDavUsername(e.target.value)}
                        className="notion-input mt-1 h-9 w-full text-sm"
                        autoComplete="off"
                        spellCheck={false}
                      />
                    </label>
                    <label className="block text-xs text-surface-500 dark:text-surface-400">
                      {t('settings.sync.webdav.password')}
                      <input
                        ref={webDavPasswordRef}
                        type="password"
                        placeholder={
                          webDavConfig?.hasPassword
                            ? t('settings.sync.webdav.passwordKeepPlaceholder')
                            : t('settings.sync.webdav.passwordPlaceholder')
                        }
                        className="notion-input mt-1 h-9 w-full text-sm"
                        autoComplete="new-password"
                        spellCheck={false}
                      />
                    </label>
                    <label className="block text-xs text-surface-500 dark:text-surface-400">
                      {t('settings.sync.webdav.remotePath')}
                      <input
                        type="text"
                        value={webDavRemotePath}
                        onChange={(e) => setWebDavRemotePath(e.target.value)}
                        placeholder="/SecurePass"
                        className="notion-input mt-1 h-9 w-full text-sm"
                        autoComplete="off"
                        spellCheck={false}
                      />
                      <span className="mt-1 block text-[11px] text-surface-400">
                        {t('settings.sync.webdav.remotePathHint')}
                      </span>
                    </label>
                  </div>

                  <div className="mb-3 space-y-2">
                    <label className="flex cursor-pointer items-center gap-2 text-sm text-surface-700 dark:text-surface-300">
                      <input
                        type="checkbox"
                        checked={webDavEnabled}
                        onChange={(e) => setWebDavEnabled(e.target.checked)}
                        className="h-4 w-4 rounded border-surface-300 accent-accent-500"
                      />
                      {t('settings.sync.webdav.enabled')}
                    </label>
                    <label className="flex cursor-pointer items-center gap-2 text-sm text-surface-700 dark:text-surface-300">
                      <input
                        type="checkbox"
                        checked={webDavAutoSyncUnlock}
                        onChange={(e) => setWebDavAutoSyncUnlock(e.target.checked)}
                        className="h-4 w-4 rounded border-surface-300 accent-accent-500"
                      />
                      {t('settings.sync.webdav.autoSyncOnUnlock')}
                    </label>
                    <label className="flex cursor-pointer items-center gap-2 text-sm text-surface-700 dark:text-surface-300">
                      <input
                        type="checkbox"
                        checked={webDavAutoSyncSave}
                        onChange={(e) => setWebDavAutoSyncSave(e.target.checked)}
                        className="h-4 w-4 rounded border-surface-300 accent-accent-500"
                      />
                      {t('settings.sync.webdav.autoSyncOnSave')}
                    </label>
                    <label className="flex cursor-pointer items-center gap-2 text-sm text-surface-700 dark:text-surface-300">
                      <input
                        type="checkbox"
                        checked={webDavAllowInsecureLocalhost}
                        onChange={(e) => setWebDavAllowInsecureLocalhost(e.target.checked)}
                        className="h-4 w-4 rounded border-surface-300 accent-accent-500"
                      />
                      {t('settings.sync.webdav.allowInsecureLocalhost')}
                    </label>
                    <p className="text-[11px] text-surface-400">
                      {t('settings.sync.webdav.allowInsecureLocalhostHint')}
                    </p>
                  </div>

                  <div className="mb-3">
                    <label className="block text-xs text-surface-500 dark:text-surface-400">
                      {t('settings.sync.webdav.periodic.label')}
                      <select
                        value={webDavPeriodicInterval}
                        onChange={(e) => setWebDavPeriodicInterval(Number(e.target.value))}
                        className="notion-input mt-1 h-9 w-full text-sm sm:w-64"
                      >
                        <option value={0}>{t('settings.sync.webdav.periodic.off')}</option>
                        <option value={5}>{t('settings.sync.webdav.periodic.5m')}</option>
                        <option value={15}>{t('settings.sync.webdav.periodic.15m')}</option>
                        <option value={30}>{t('settings.sync.webdav.periodic.30m')}</option>
                        <option value={60}>{t('settings.sync.webdav.periodic.60m')}</option>
                      </select>
                    </label>
                    <p className="mt-1 text-[11px] text-surface-400">
                      {t('settings.sync.webdav.periodic.hint')}
                    </p>
                  </div>

                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      className="notion-button-ghost h-8 text-xs disabled:opacity-50"
                      disabled={isTestingWebDav}
                      onClick={() => void handleTestWebDav()}
                    >
                      {isTestingWebDav
                        ? t('settings.sync.webdav.testing')
                        : t('settings.sync.webdav.testConnection')}
                    </button>
                    <button
                      type="button"
                      className="notion-button h-8 text-xs disabled:opacity-50"
                      disabled={isSavingWebDav}
                      onClick={() => void handleSaveWebDav()}
                    >
                      {isSavingWebDav
                        ? t('settings.sync.webdav.saving')
                        : t('settings.sync.webdav.save')}
                    </button>
                    <button
                      type="button"
                      className="notion-button-ghost h-8 text-xs disabled:opacity-50"
                      disabled={isSyncingWebDav || !webDavConfig?.enabled}
                      onClick={() => void handleSyncWebDavNow()}
                    >
                      {isSyncingWebDav
                        ? t('settings.sync.webdav.syncing')
                        : t('settings.sync.webdav.syncNow')}
                    </button>
                    <button
                      type="button"
                      className="notion-button-danger h-8 text-xs disabled:opacity-50"
                      disabled={!webDavConfig}
                      onClick={() => setShowDisconnectWebDavConfirm(true)}
                    >
                      {t('settings.sync.webdav.disconnect')}
                    </button>
                  </div>

                  {webDavMessage && (
                    <p className="mt-2 text-xs text-green-600 dark:text-green-400" role="status">
                      {webDavMessage}
                    </p>
                  )}
                  {webDavError && (
                    <p className="mt-2 text-xs text-danger-500" role="alert">
                      {webDavError}
                    </p>
                  )}
                </div>
              </div>
            </section>
          )}

          {/* About */}
          {activeSection === 'about' && (
            <section>
              <h2 className="mb-6 text-lg font-semibold text-surface-900 dark:text-surface-50">
                {t('settings.about.heading')}
              </h2>

              <div className="space-y-6">
                <div className="flex items-center gap-4">
                  <div className="flex h-16 w-16 items-center justify-center rounded-xl bg-accent-500 text-2xl font-bold text-white">
                    SP
                  </div>
                  <div>
                    <h3 className="text-xl font-bold text-surface-900 dark:text-surface-50">
                      {APP_NAME}
                    </h3>
                    <p className="text-sm text-surface-500">
                      {t('settings.about.versionValue', { version: APP_VERSION })}
                    </p>
                  </div>
                </div>

                <div className="divide-y divide-surface-200 rounded-lg border border-surface-200 dark:divide-surface-700 dark:border-surface-700">
                  <div className="flex justify-between px-4 py-3">
                    <span className="text-sm text-surface-600 dark:text-surface-400">
                      {t('settings.about.application')}
                    </span>
                    <span className="text-sm font-medium text-surface-800 dark:text-surface-200">
                      {APP_NAME}
                    </span>
                  </div>
                  <div className="flex justify-between px-4 py-3">
                    <span className="text-sm text-surface-600 dark:text-surface-400">
                      {t('settings.about.version')}
                    </span>
                    <span className="text-sm font-medium text-surface-800 dark:text-surface-200">
                      {APP_VERSION}
                    </span>
                  </div>
                  <div className="flex justify-between px-4 py-3">
                    <span className="text-sm text-surface-600 dark:text-surface-400">
                      {t('settings.about.architecture')}
                    </span>
                    <span className="text-sm font-medium text-surface-800 dark:text-surface-200">
                      {t('settings.about.architectureValue')}
                    </span>
                  </div>
                  <div className="flex justify-between px-4 py-3">
                    <span className="text-sm text-surface-600 dark:text-surface-400">
                      {t('settings.about.encryption')}
                    </span>
                    <span className="text-sm font-medium text-surface-800 dark:text-surface-200">
                      {t('settings.about.encryptionValue')}
                    </span>
                  </div>
                  <div className="flex justify-between px-4 py-3">
                    <span className="text-sm text-surface-600 dark:text-surface-400">
                      {t('settings.about.license')}
                    </span>
                    <span className="text-sm font-medium text-surface-800 dark:text-surface-200">
                      {t('settings.about.licenseValue')}
                    </span>
                  </div>
                </div>

                {/* Fase 2 (v0.10.0): Software Updates in About */}
                <div className="rounded-lg border border-surface-200 dark:border-surface-700">
                  <div className="flex items-center justify-between px-4 py-3">
                    <h3 className="text-sm font-semibold text-surface-900 dark:text-surface-50">
                      {t('settings.about.updates.title')}
                    </h3>
                    {lastCheckedAt && (
                      <span className="text-xs text-surface-400 dark:text-surface-500">
                        {t('settings.about.updates.lastChecked', {
                          time: new Date(lastCheckedAt).toLocaleTimeString(),
                        })}
                      </span>
                    )}
                  </div>
                  <div className="border-t border-surface-200 px-4 py-3 dark:border-surface-700">
                    <p className="text-sm text-surface-600 dark:text-surface-400">
                      {updateStatus === 'checking' && t('settings.about.updates.checking')}
                      {updateStatus === 'available' &&
                        updateInfo &&
                        t('settings.about.updates.available', { version: updateInfo.version })}
                      {updateStatus === 'not-available' && t('settings.about.updates.upToDate')}
                      {updateStatus === 'downloading' &&
                        t('settings.about.updates.downloading', {
                          percent: Math.round(updateProgress?.percent ?? 0),
                        })}
                      {updateStatus === 'downloaded' && t('settings.about.updates.downloaded')}
                      {updateStatus === 'error' &&
                        t(
                          updateError === 'updateUnavailable'
                            ? 'settings.about.updates.unavailable'
                            : 'settings.about.updates.error',
                        )}
                      {updateStatus === 'idle' && t('settings.about.updates.idle')}
                    </p>
                    {updateStatus === 'downloading' && (
                      <div
                        className="mt-3 h-1.5 overflow-hidden rounded-full bg-surface-200 dark:bg-surface-700"
                        role="progressbar"
                        aria-valuenow={Math.round(updateProgress?.percent ?? 0)}
                        aria-valuemin={0}
                        aria-valuemax={100}
                      >
                        <div
                          className="h-full bg-accent-500 transition-all"
                          style={{ width: `${Math.round(updateProgress?.percent ?? 0)}%` }}
                        />
                      </div>
                    )}
                    <div className="mt-4 flex flex-wrap gap-2">
                      {(updateStatus === 'idle' ||
                        updateStatus === 'not-available' ||
                        updateStatus === 'error') && (
                        <button
                          type="button"
                          onClick={() => void checkForUpdates()}
                          className="notion-button text-xs"
                        >
                          {t('settings.about.updates.check')}
                        </button>
                      )}
                      {updateStatus === 'available' && (
                        <button
                          type="button"
                          onClick={() => void downloadUpdate()}
                          className="notion-button text-xs"
                        >
                          {t('settings.about.updates.download')}
                        </button>
                      )}
                      {updateStatus === 'downloaded' && (
                        <button
                          type="button"
                          onClick={() => void quitAndInstall()}
                          className="notion-button text-xs"
                        >
                          {t('settings.about.updates.restartInstall')}
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                <p className="text-xs leading-relaxed text-surface-400 dark:text-surface-500">
                  {t('settings.about.description')}
                </p>
              </div>
            </section>
          )}
        </div>
      </div>

      <RecoveryKitModal
        isOpen={showRecoveryKitModal}
        kit={generatedKit}
        onClose={() => {
          setShowRecoveryKitModal(false);
          setGeneratedKit(null);
        }}
        onSaved={() => {
          void loadRecoveryStatus();
        }}
      />
      <ImportDialog
        isOpen={showImportDialog}
        onClose={() => setShowImportDialog(false)}
        activeVaultName={activeVaultName}
      />
      <ExportDialog
        isOpen={showExportDialog}
        onClose={() => setShowExportDialog(false)}
        activeVaultName={activeVaultName}
      />
      <ConfirmDialog
        isOpen={showResetUsageConfirm}
        title={t('settings.privacy.usageTracking.resetConfirmTitle')}
        message={t('settings.privacy.usageTracking.resetConfirmMessage')}
        confirmLabel={t('settings.privacy.usageTracking.resetConfirmButton')}
        cancelLabel={t('settings.privacy.usageTracking.cancel')}
        variant="danger"
        onConfirm={() => {
          setShowResetUsageConfirm(false);
          void (async () => {
            try {
              const result = await window.electron.items.resetUsage();
              setUsageResetMessage(
                result.success
                  ? t('settings.privacy.usageTracking.resetSuccess')
                  : t('settings.privacy.usageTracking.resetFailed'),
              );
            } catch {
              setUsageResetMessage(t('settings.privacy.usageTracking.resetFailed'));
            }
          })();
        }}
        onCancel={() => setShowResetUsageConfirm(false)}
      />
      <ConfirmDialog
        isOpen={showClearAuditConfirm}
        title={t('settings.security.auditLog.clearConfirmTitle')}
        message={t('settings.security.auditLog.clearConfirmMessage')}
        confirmLabel={t('settings.security.auditLog.clearConfirmButton')}
        cancelLabel={t('settings.security.auditLog.cancel')}
        variant="danger"
        onConfirm={() => {
          void handleClearAuditLog();
        }}
        onCancel={() => setShowClearAuditConfirm(false)}
      />
      <ConfirmDialog
        isOpen={trustedRevokeTarget !== null}
        title={t('settings.security.trustedBrowsers.revokeConfirmTitle')}
        message={t('settings.security.trustedBrowsers.revokeConfirmMessage', {
          label: trustedRevokeTarget?.label ?? '',
        })}
        confirmLabel={t('settings.security.trustedBrowsers.revokeConfirmButton')}
        cancelLabel={t('settings.security.trustedBrowsers.cancel')}
        variant="danger"
        onConfirm={() => {
          void handleConfirmRevokeTrusted();
        }}
        onCancel={() => setTrustedRevokeTarget(null)}
      />
      <ConfirmDialog
        isOpen={deleteSnapshotTarget !== null}
        title={t('settings.autoBackup.deleteConfirmTitle')}
        message={t('settings.autoBackup.deleteConfirm')}
        confirmLabel={t('settings.autoBackup.deleteSnapshot')}
        cancelLabel={t('settings.autoBackup.restore.cancel')}
        variant="danger"
        onConfirm={() => {
          if (deleteSnapshotTarget) {
            void handleConfirmDeleteSnapshot(deleteSnapshotTarget.filePath);
          }
        }}
        onCancel={() => setDeleteSnapshotTarget(null)}
      />
      <ConfirmDialog
        isOpen={showDisconnectWebDavConfirm}
        title={t('settings.sync.webdav.disconnectConfirmTitle')}
        message={t('settings.sync.webdav.disconnectConfirmMessage')}
        confirmLabel={t('settings.sync.webdav.disconnectConfirmButton')}
        cancelLabel={t('settings.autoBackup.restore.cancel')}
        variant="danger"
        onConfirm={() => {
          void handleConfirmDisconnectWebDav();
        }}
        onCancel={() => setShowDisconnectWebDavConfirm(false)}
      />
      <SnapshotRestoreDialog
        isOpen={restoreTarget !== null}
        snapshot={restoreTarget}
        activeVaultName={activeVaultName}
        onClose={() => setRestoreTarget(null)}
        onRestored={handleSnapshotRestored}
      />
    </div>
  );
}
