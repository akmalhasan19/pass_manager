import { create } from 'zustand';
import type { VaultRegistryEntry } from '../../shared/types';
import { useUIStore } from './uiStore';
import { useItemStore } from './itemStore';
import { useFolderStore } from './folderStore';
import { useToastStore } from './toastStore';
import { useErrorStore } from './errorStore';
import { useSettingsStore } from './settingsStore';
import { otpTimerService } from '../services/otpTimerService';
import { t } from '../i18n/useTranslation';

export type AuthStatus = 'idle' | 'checking' | 'setup' | 'locked' | 'unlocked' | 'error';

interface AuthState {
  status: AuthStatus;
  error: string | null;
  vaultError: string | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  activeVaultId: string | null;
  activeVaultName: string | null;
  selectedVaultId: string | null;
  vaults: VaultRegistryEntry[];
  isLoadingVaults: boolean;
  isCreatingVault: boolean;
  isSwitchingVault: boolean;
  isDeletingVault: boolean;
  isRenamingVault: boolean;
  isSettingDefaultVault: boolean;
  isBackingUpVault: boolean;
  isRestoringVault: boolean;
  isLinkingVault: boolean;
  throttleRetryAfterMs: number;
  throttleFailedAttempts: number;
  checkAuth: () => Promise<void>;
  initApp: (password: string, keyfilePath?: string) => Promise<void>;
  unlock: (password: string, keyfilePath?: string) => Promise<void>;
  lock: () => Promise<void>;
  changePassword: (oldPassword: string, newPassword: string) => Promise<void>;
  selectVault: (vaultId: string, masterPassword: string, keyfilePath?: string) => Promise<void>;
  createVault: (
    name: string,
    masterPassword: string,
    options?: {
      storageMode?: 'managed' | 'portable';
      portableDirectory?: string;
      keyfilePath?: string;
    },
  ) => Promise<boolean>;
  linkPortable: (directoryPath: string, displayName?: string) => Promise<boolean>;
  importVault: (filePath: string, name: string) => Promise<boolean>;
  deleteVault: (
    vaultId: string,
    deleteDatabaseFile?: boolean,
    deleteAttachments?: boolean,
  ) => Promise<boolean>;
  renameVault: (vaultId: string, name: string) => Promise<boolean>;
  setDefaultVault: (vaultId: string) => Promise<boolean>;
  backupVault: (vaultId: string) => Promise<boolean>;
  restoreVault: (filePath: string, name: string) => Promise<boolean>;
  clearError: () => void;
  clearVaultError: () => void;
  refreshThrottleStatus: (vaultId?: string | null) => Promise<void>;
  clearThrottle: () => void;
  setSelectedVaultId: (vaultId: string | null) => void;
  loadVaults: () => Promise<void>;
  refreshActiveVaultName: () => void;
}

function deriveFlags(status: AuthStatus): { isAuthenticated: boolean; isLoading: boolean } {
  return {
    isAuthenticated: status === 'unlocked',
    isLoading: status === 'idle' || status === 'checking',
  };
}

/**
 * Resolve the display name for a vault from the vault list.
 */
function resolveVaultName(vaults: VaultRegistryEntry[], vaultId: string | null): string | null {
  if (!vaultId) return null;
  const vault = vaults.find((v) => v.id === vaultId);
  return vault?.name ?? null;
}

/**
 * Reset all renderer stores that hold vault-specific data.
 *
 * SECURITY: Must be called AFTER the old vault is locked (keys wiped) and
 * BEFORE the new vault is loaded. This prevents:
 * - Decrypted passwords from the old vault leaking into the new vault's UI
 * - Selected folder/item IDs from the old vault being used in the new vault
 * - Stale search results or cached data from the old vault
 *
 * Order matters:
 * 1. clearSensitiveData() overwrites plaintext passwords/notes before reset()
 * 2. Folder store reset clears selectedFolderId and expandedFolderIds
 * 3. UI store reset returns to home view and closes panels/search
 * 4. Settings store reset forces re-fetch for the new vault's preferences
 * 5. Toast/error stores cleared to avoid confusing stale notifications
 */
function resetAllVaultStores(): void {
  // SECURITY: Wipe decrypted passwords/notes first, then clear all item state
  useItemStore.getState().clearSensitiveData();
  useFolderStore.getState().reset();
  useUIStore.getState().reset();
  useSettingsStore.getState().reset();
  useToastStore.getState().clearToasts();
  useErrorStore.getState().clearAll();

  // PERFORMANCE: Reset global OTP timer to prevent timer zombies
  // after vault lock or switch. All OTP subscriptions are cleared
  // and the shared setInterval is stopped.
  otpTimerService.reset();
}

export const useAuthStore = create<AuthState>((set, get) => ({
  status: 'idle',
  error: null,
  vaultError: null,
  activeVaultId: null,
  activeVaultName: null,
  selectedVaultId: null,
  vaults: [],
  isLoadingVaults: false,
  isCreatingVault: false,
  isSwitchingVault: false,
  isDeletingVault: false,
  isRenamingVault: false,
  isSettingDefaultVault: false,
  isBackingUpVault: false,
  isRestoringVault: false,
  isLinkingVault: false,
  throttleRetryAfterMs: 0,
  throttleFailedAttempts: 0,
  ...deriveFlags('idle'),

  refreshThrottleStatus: async (vaultId?: string | null) => {
    const targetVaultId = vaultId ?? get().selectedVaultId ?? undefined;
    if (!window.electron?.auth?.getThrottleStatus) {
      set({ throttleRetryAfterMs: 0, throttleFailedAttempts: 0 });
      return;
    }
    try {
      const result = await window.electron.auth.getThrottleStatus(targetVaultId);
      if (result.success && result.data && get().selectedVaultId === (targetVaultId ?? null)) {
        set({
          throttleRetryAfterMs: result.data.retryAfterMs,
          throttleFailedAttempts: result.data.failedAttempts,
        });
      } else if (result.success && result.data && vaultId) {
        set({
          throttleRetryAfterMs: result.data.retryAfterMs,
          throttleFailedAttempts: result.data.failedAttempts,
        });
      }
    } catch {
      // Non-fatal: the lock screen keeps its last known throttle state.
    }
  },

  clearThrottle: () => set({ throttleRetryAfterMs: 0, throttleFailedAttempts: 0 }),

  /**
   * Loads the vault list from the main process via IPC.
   * Tracks loading state and surfaces errors rather than silently swallowing them.
   */
  loadVaults: async () => {
    set({ isLoadingVaults: true, vaultError: null });
    try {
      if (!window.electron) {
        set({ isLoadingVaults: false });
        return;
      }
      const result = await window.electron.vaults.list();
      if (result.success) {
        set({ vaults: result.data, isLoadingVaults: false });
      } else {
        set({
          isLoadingVaults: false,
          vaultError: result.error || t('vault.error.loadFailed'),
        });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : t('vault.error.loadFailed');
      set({ isLoadingVaults: false, vaultError: message });
    }
  },

  /**
   * Refreshes the activeVaultName from the current vault list.
   * Call after loadVaults or after any vault rename/delete.
   */
  refreshActiveVaultName: () => {
    const { vaults, activeVaultId } = get();
    set({ activeVaultName: resolveVaultName(vaults, activeVaultId) });
  },

  setSelectedVaultId: (vaultId: string | null) => {
    set({ selectedVaultId: vaultId, throttleRetryAfterMs: 0, throttleFailedAttempts: 0 });
    void get().refreshThrottleStatus(vaultId);
  },

  checkAuth: async () => {
    set({ status: 'checking', error: null, ...deriveFlags('checking') });
    try {
      const result = await window.electron.auth.check();

      // Load vault list for UI display (vault selector, migration handling)
      let vaults: VaultRegistryEntry[] = [];
      try {
        const listResult = await window.electron.vaults.list();
        if (listResult.success) {
          vaults = listResult.data;
        }
      } catch {
        // Non-critical: continue with empty vault list
      }

      if (result.initialized) {
        // App is initialized — determine active vault context
        const resolvedVaultId = result.vaultId ?? null;
        const resolvedVaultName = result.vaultName ?? resolveVaultName(vaults, resolvedVaultId);

        set({
          status: 'locked',
          activeVaultId: resolvedVaultId,
          activeVaultName: resolvedVaultName,
          selectedVaultId: resolvedVaultId,
          vaults,
          ...deriveFlags('locked'),
        });
      } else if (vaults.length > 0) {
        // App not initialized but vaults exist (edge case: auth file missing but registry intact)
        // Show locked screen with vault selector so user can attempt unlock or create new vault
        const defaultVault = vaults.find((v) => v.isDefault) ?? vaults[0];
        set({
          status: 'locked',
          activeVaultId: null,
          activeVaultName: null,
          selectedVaultId: defaultVault.id,
          vaults,
          ...deriveFlags('locked'),
        });
      } else {
        // No vaults exist — show setup flow
        set({
          status: 'setup',
          activeVaultId: null,
          activeVaultName: null,
          selectedVaultId: null,
          vaults,
          ...deriveFlags('setup'),
        });
      }
    } catch {
      // On error, fall back to setup (first-time user or corrupted state)
      const next: AuthStatus = 'setup';
      set({
        status: next,
        activeVaultId: null,
        activeVaultName: null,
        selectedVaultId: null,
        vaults: [],
        ...deriveFlags(next),
      });
    }
  },

  initApp: async (password: string, keyfilePath?: string) => {
    set({
      status: 'checking',
      error: null,
      vaultError: null,
      isCreatingVault: true,
      ...deriveFlags('checking'),
    });
    try {
      if (!window.electron) {
        throw new Error(t('auth.error.ipcUnavailable'));
      }
      const result = keyfilePath
        ? await window.electron.auth.init(password, undefined, keyfilePath)
        : await window.electron.auth.init(password);
      if (!result.success) {
        set({
          status: 'setup',
          activeVaultId: null,
          activeVaultName: null,
          error: result.error || t('auth.error.failedInit'),
          isCreatingVault: false,
          ...deriveFlags('setup'),
        });
        return;
      }

      // After successful init, reload vault list to pick up the newly created default vault
      let vaults: VaultRegistryEntry[] = [];
      try {
        const listResult = await window.electron.vaults.list();
        if (listResult.success) {
          vaults = listResult.data;
        }
      } catch {
        // Non-critical
      }

      const newVaultId = result.vaultId ?? null;
      set({
        status: 'unlocked',
        activeVaultId: newVaultId,
        activeVaultName: resolveVaultName(vaults, newVaultId),
        selectedVaultId: newVaultId,
        vaults,
        error: null,
        vaultError: null,
        isCreatingVault: false,
        ...deriveFlags('unlocked'),
      });

      // Enable global shortcuts and quick picker when vault is unlocked
      try {
        await window.electron.shortcuts.enabledState(false);
        await window.electron.shortcuts.register();
      } catch {
        // Non-fatal: shortcuts are optional
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : t('auth.error.failedInit');
      set({
        status: 'setup',
        activeVaultId: null,
        activeVaultName: null,
        error: message,
        isCreatingVault: false,
        ...deriveFlags('setup'),
      });
    }
  },

  unlock: async (password: string, keyfilePath?: string) => {
    const { selectedVaultId, vaults } = get();
    set({ status: 'checking', error: null, ...deriveFlags('checking') });
    try {
      if (!window.electron) {
        throw new Error(t('auth.error.ipcUnavailable'));
      }
      // Pass selectedVaultId so the main process unlocks the correct vault.
      // If null, main process falls back to default vault or legacy migration.
      const result = keyfilePath
        ? await window.electron.auth.unlock(password, selectedVaultId ?? undefined, keyfilePath)
        : await window.electron.auth.unlock(password, selectedVaultId ?? undefined);
      if (!result.success) {
        set({
          status: 'locked',
          activeVaultId: null,
          activeVaultName: null,
          error: result.error || t('auth.error.incorrectPassword'),
          throttleRetryAfterMs: result.throttled ? (result.retryAfterMs ?? 0) : 0,
          throttleFailedAttempts: result.failedAttempts ?? get().throttleFailedAttempts,
          ...deriveFlags('locked'),
        });
        return;
      }
      const unlockedVaultId = result.vaultId ?? selectedVaultId ?? null;
      set({
        status: 'unlocked',
        activeVaultId: unlockedVaultId,
        activeVaultName: resolveVaultName(vaults, unlockedVaultId),
        selectedVaultId: unlockedVaultId,
        error: null,
        throttleRetryAfterMs: 0,
        throttleFailedAttempts: 0,
        ...deriveFlags('unlocked'),
      });

      // Enable global shortcuts and quick picker when vault is unlocked
      try {
        await window.electron.shortcuts.enabledState(false);
        await window.electron.shortcuts.register();
      } catch {
        // Non-fatal: shortcuts are optional
      }

      // Trigger Argon2id migration if the vault is still using PBKDF2.
      // This runs in the background so the user can immediately start
      // using the vault while the re-encryption happens asynchronously.
      if (result.needsMigration) {
        // Check if Argon2id is unavailable before showing migration toast
        if (result.argon2idUnavailable) {
          // Argon2id is not available - show warning but don't block user
          useToastStore
            .getState()
            .addToast(t('security.migration.argon2idUnavailable'), 'info', 8000);
        } else {
          useToastStore.getState().addToast(t('security.migration.inProgress'), 'info', 6000);

          // Fire-and-forget: migration runs in the main process without
          // blocking the renderer. The user sees a non-blocking info toast.
          window.electron.auth
            .migrateKdf()
            .then((migrationResult) => {
              if (migrationResult.success) {
                useToastStore.getState().addToast(t('security.migration.success'), 'success', 5000);
              } else if (migrationResult.fallbackToPbkdf2) {
                // Argon2id unavailable - show warning instead of error
                useToastStore
                  .getState()
                  .addToast(t('security.migration.argon2idUnavailable'), 'info', 8000);
              } else {
                // Surface the underlying error first.
                useToastStore
                  .getState()
                  .addToast(
                    t('security.migration.failed', { error: migrationResult.error || '' }),
                    'error',
                    8000,
                  );
                // If the pre-migration backup is still on disk, surface a
                // longer-lived info toast so the user knows how to recover
                // manually. The full instructions are also stored on the
                // result for callers that want to render a dedicated UI.
                if (migrationResult.backupAvailable && migrationResult.manualRecoveryInstructions) {
                  const firstLine =
                    migrationResult.manualRecoveryInstructions
                      .split('\n')
                      .find((line) => line.trim().length > 0) ?? '';
                  useToastStore
                    .getState()
                    .addToast(
                      t('security.migration.recoveryAvailable', { summary: firstLine }),
                      'info',
                      12000,
                    );
                }
              }
            })
            .catch(() => {
              useToastStore
                .getState()
                .addToast(
                  t('security.migration.failed', { error: 'IPC call failed' }),
                  'error',
                  8000,
                );
            });
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : t('auth.error.failedUnlock');
      set({
        status: 'locked',
        activeVaultId: null,
        activeVaultName: null,
        error: message,
        ...deriveFlags('locked'),
      });
    }
  },

  lock: async () => {
    set({ status: 'checking', ...deriveFlags('checking') });
    try {
      if (window.electron) {
        await window.electron.auth.lock();
      }
    } catch {
      // Lock should always proceed even if IPC fails
    } finally {
      // SECURITY: Wipe all decrypted data from renderer stores before lock.
      resetAllVaultStores();
      // SECURITY: Remove all IPC listeners to prevent lingering references
      // that could hold sensitive data in closure scope after lock.
      try {
        window.electron?.auth?.cleanupListeners?.();
      } catch {
        // Cleanup should not block lock
      }
      // Disable global shortcuts when vault is locked
      try {
        await window.electron?.shortcuts?.enabledState(true);
        await window.electron?.shortcuts?.unregister();
      } catch {
        // Non-fatal: shortcuts cleanup is best-effort
      }
      set({
        status: 'locked',
        activeVaultId: null,
        activeVaultName: null,
        // Keep selectedVaultId so the lock screen knows which vault to unlock
        error: null,
        ...deriveFlags('locked'),
      });
    }
  },

  changePassword: async (oldPassword: string, newPassword: string) => {
    set({ error: null });
    try {
      if (!window.electron) {
        throw new Error(t('auth.error.ipcUnavailable'));
      }
      await window.electron.auth.changePassword(oldPassword, newPassword);
    } catch (err) {
      const message = err instanceof Error ? err.message : t('auth.error.failedChangePassword');
      set({ error: message });
      throw err;
    }
  },

  /**
   * Switches to a different vault with secure memory handling.
   *
   * SECURITY FLOW:
   * 1. Wipe all renderer-side sensitive data (items, folders, UI state, toasts, errors).
   * 2. Remove IPC listeners to prevent stale closures holding vault-specific data.
   * 3. Call main process VAULT_SELECT which locks the old vault (wipes keys, closes DB)
   *    and unlocks the target vault with the provided password.
   * 4. On success: transition to unlocked, show security toast confirming old vault was secured.
   * 5. On failure: transition to locked (no vault is open), surface error.
   */
  selectVault: async (vaultId: string, masterPassword: string, keyfilePath?: string) => {
    // Resolve vault name BEFORE clearing stores (resetAllVaultStores clears vault list)
    const { vaults } = get();
    const targetVaultName = resolveVaultName(vaults, vaultId) ?? vaultId;

    set({
      status: 'checking',
      error: null,
      vaultError: null,
      isSwitchingVault: true,
      ...deriveFlags('checking'),
    });

    // SECURITY: Wipe all renderer stores that hold vault-specific data.
    // This happens BEFORE the IPC call so that even if the switch fails,
    // decrypted passwords and cached items from the old vault are cleared.
    resetAllVaultStores();
    try {
      window.electron?.auth?.cleanupListeners?.();
    } catch {
      // Cleanup should not block vault switch
    }

    try {
      if (!window.electron) {
        throw new Error(t('auth.error.ipcUnavailable'));
      }

      const result = keyfilePath
        ? await window.electron.vaults.select(vaultId, masterPassword, keyfilePath)
        : await window.electron.vaults.select(vaultId, masterPassword);

      if (!result.success) {
        // Vault switch failed — no vault is open, go to locked state
        const errorMsg = result.error || t('auth.error.failedUnlock');
        set({
          status: 'locked',
          activeVaultId: null,
          activeVaultName: null,
          selectedVaultId: vaultId,
          error: null,
          vaultError: t('vault.error.switchFailed', {
            vaultName: targetVaultName,
            error: errorMsg,
          }),
          isSwitchingVault: false,
          throttleRetryAfterMs: result.throttled ? (result.retryAfterMs ?? 0) : 0,
          throttleFailedAttempts: result.failedAttempts ?? get().throttleFailedAttempts,
          ...deriveFlags('locked'),
        });
        return;
      }

      // Reload vault list to reflect any metadata changes (e.g. lastOpenedAt)
      let updatedVaults: VaultRegistryEntry[] = [];
      try {
        const listResult = await window.electron.vaults.list();
        if (listResult.success) {
          updatedVaults = listResult.data;
        }
      } catch {
        // Non-critical
      }

      // Vault switch succeeded — old vault was locked (keys wiped), new vault is unlocked
      set({
        status: 'unlocked',
        activeVaultId: vaultId,
        activeVaultName: resolveVaultName(updatedVaults, vaultId),
        selectedVaultId: vaultId,
        vaults: updatedVaults,
        error: null,
        vaultError: null,
        isSwitchingVault: false,
        throttleRetryAfterMs: 0,
        throttleFailedAttempts: 0,
        ...deriveFlags('unlocked'),
      });

      // SECURITY: Show toast confirming the old vault was secured and the new vault is ready.
      // This reassures the user that key material was properly wiped during the transition.
      useToastStore.getState().addToast(t('security.vaultSwitch.success'), 'success', 5000);
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : t('auth.error.failedUnlock');
      set({
        status: 'locked',
        activeVaultId: null,
        activeVaultName: null,
        selectedVaultId: vaultId,
        error: null,
        vaultError: t('vault.error.switchFailed', { vaultName: targetVaultName, error: errorMsg }),
        isSwitchingVault: false,
        ...deriveFlags('locked'),
      });
    }
  },

  /**
   * Creates a new vault from the lock screen.
   * Uses the VAULT_CREATE IPC which creates the vault, initializes the DB,
   * sets up auth, and unlocks the vault in one call.
   *
   * On success, transitions directly to 'unlocked' state.
   */
  createVault: async (
    name: string,
    masterPassword: string,
    options?: {
      storageMode?: 'managed' | 'portable';
      portableDirectory?: string;
      keyfilePath?: string;
    },
  ) => {
    set({ isCreatingVault: true, vaultError: null });
    try {
      if (!window.electron) {
        throw new Error(t('auth.error.ipcUnavailable'));
      }

      const result = await window.electron.vaults.create({
        name,
        masterPassword,
        storageMode: options?.storageMode,
        portableDirectory: options?.portableDirectory,
        ...(options?.keyfilePath ? { keyfilePath: options.keyfilePath } : {}),
      });

      if (!result.success) {
        set({
          isCreatingVault: false,
          vaultError: result.error || t('vault.error.createFailed'),
        });
        return false;
      }

      // Reload vault list to include the newly created vault
      let updatedVaults: VaultRegistryEntry[] = [];
      try {
        const listResult = await window.electron.vaults.list();
        if (listResult.success) {
          updatedVaults = listResult.data;
        }
      } catch {
        // Non-critical
      }

      const createdVaultId = result.data?.id ?? null;
      set({
        status: 'unlocked',
        activeVaultId: createdVaultId,
        activeVaultName: resolveVaultName(updatedVaults, createdVaultId),
        selectedVaultId: createdVaultId,
        vaults: updatedVaults,
        isCreatingVault: false,
        vaultError: null,
        ...deriveFlags('unlocked'),
      });

      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : t('vault.error.createFailed');
      set({ isCreatingVault: false, vaultError: message });
      return false;
    }
  },

  /**
   * Links an existing portable vault folder to this PC without copying files.
   * On success, selects the linked vault so the user can unlock it.
   */
  linkPortable: async (directoryPath: string, displayName?: string) => {
    set({ isLinkingVault: true, vaultError: null });
    try {
      if (!window.electron) {
        throw new Error(t('auth.error.ipcUnavailable'));
      }

      const result = await window.electron.vaults.linkPortable({ directoryPath, displayName });

      if (!result.success) {
        set({
          isLinkingVault: false,
          vaultError: result.error || t('portableVault.linkError'),
        });
        return false;
      }

      let updatedVaults: VaultRegistryEntry[] = [];
      try {
        const listResult = await window.electron.vaults.list();
        if (listResult.success) {
          updatedVaults = listResult.data;
        }
      } catch {
        // Non-critical
      }

      const linkedVaultId = result.data?.id ?? null;
      const linkedVaultName =
        result.data?.name ?? resolveVaultName(updatedVaults, linkedVaultId) ?? '';
      set({
        status: 'locked',
        activeVaultId: null,
        activeVaultName: null,
        selectedVaultId: linkedVaultId,
        vaults: updatedVaults,
        isLinkingVault: false,
        vaultError: null,
        ...deriveFlags('locked'),
      });

      useToastStore
        .getState()
        .addToast(t('portableVault.linkSuccess', { name: linkedVaultName }), 'success', 5000);
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : t('portableVault.linkError');
      set({ isLinkingVault: false, vaultError: message });
      return false;
    }
  },

  /**
   * Imports an existing vault database file from the lock screen.
   * Copies the database file into the managed vaults directory and
   * registers it in the vault registry.
   *
   * The vault is NOT unlocked after import — the user must provide
   * the correct master password to unlock it separately.
   */
  importVault: async (filePath: string, name: string) => {
    set({ isCreatingVault: true, vaultError: null });
    try {
      if (!window.electron) {
        throw new Error(t('auth.error.ipcUnavailable'));
      }

      const result = await window.electron.vaults.importExisting({ filePath, name });

      if (!result.success) {
        set({
          isCreatingVault: false,
          vaultError: result.error || t('vault.error.importFailed'),
        });
        return false;
      }

      // Reload vault list to include the imported vault
      let updatedVaults: VaultRegistryEntry[] = [];
      try {
        const listResult = await window.electron.vaults.list();
        if (listResult.success) {
          updatedVaults = listResult.data;
        }
      } catch {
        // Non-critical
      }

      // Select the newly imported vault so the user can unlock it
      const importedVaultId = result.data?.id ?? null;
      set({
        status: 'locked',
        activeVaultId: null,
        activeVaultName: null,
        selectedVaultId: importedVaultId,
        vaults: updatedVaults,
        isCreatingVault: false,
        vaultError: null,
        ...deriveFlags('locked'),
      });

      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : t('vault.error.importFailed');
      set({ isCreatingVault: false, vaultError: message });
      return false;
    }
  },

  /**
   * Deletes a vault from the registry and optionally removes its database
   * file and attachments. If the vault being deleted is currently active,
   * the main process will lock it first.
   */
  deleteVault: async (vaultId: string, deleteDatabaseFile = true, deleteAttachments = true) => {
    const { vaults } = get();
    const targetVaultName = resolveVaultName(vaults, vaultId) ?? vaultId;

    set({ isDeletingVault: true, vaultError: null });
    try {
      if (!window.electron) {
        throw new Error(t('auth.error.ipcUnavailable'));
      }

      const result = await window.electron.vaults.delete(
        vaultId,
        deleteDatabaseFile,
        deleteAttachments,
      );

      if (!result.success) {
        set({
          isDeletingVault: false,
          vaultError: t('vault.error.deleteFailed', {
            vaultName: targetVaultName,
            error: result.error || '',
          }),
        });
        return false;
      }

      // Reload vault list
      const listResult = await window.electron.vaults.list();
      const updatedVaults = listResult.success ? listResult.data : [];

      // If the deleted vault was the active one, reset to locked state
      const { activeVaultId } = get();
      if (activeVaultId === vaultId) {
        resetAllVaultStores();
        set({
          status: 'locked',
          activeVaultId: null,
          activeVaultName: null,
          selectedVaultId: updatedVaults.length > 0 ? updatedVaults[0].id : null,
          vaults: updatedVaults,
          isDeletingVault: false,
          vaultError: null,
          ...deriveFlags('locked'),
        });
      } else {
        set({ vaults: updatedVaults, isDeletingVault: false, vaultError: null });
      }

      const wasUnlink = !deleteDatabaseFile && !deleteAttachments;
      useToastStore
        .getState()
        .addToast(
          wasUnlink
            ? t('portableVault.unlinkSuccess')
            : t('vault.success.deleted', { vaultName: targetVaultName }),
          'success',
          5000,
        );
      return true;
    } catch (err) {
      const errorMsg =
        err instanceof Error
          ? err.message
          : t('vault.error.deleteFailed', { vaultName: targetVaultName, error: '' });
      set({ isDeletingVault: false, vaultError: errorMsg });
      return false;
    }
  },

  /**
   * Renames a vault in the registry.
   * If the renamed vault is the active vault, updates the display name.
   */
  renameVault: async (vaultId: string, name: string) => {
    set({ isRenamingVault: true, vaultError: null });
    try {
      if (!window.electron) {
        throw new Error(t('auth.error.ipcUnavailable'));
      }

      const result = await window.electron.vaults.rename(vaultId, name);

      if (!result.success) {
        set({
          isRenamingVault: false,
          vaultError: result.error || t('vault.error.renameFailed'),
        });
        return false;
      }

      // Reload vault list
      let updatedVaults: VaultRegistryEntry[] = [];
      try {
        const listResult = await window.electron.vaults.list();
        if (listResult.success) {
          updatedVaults = listResult.data;
        }
      } catch {
        // Non-critical
      }

      const { activeVaultId } = get();
      set({
        vaults: updatedVaults,
        isRenamingVault: false,
        vaultError: null,
        // Update activeVaultName if the renamed vault is the active one
        activeVaultName: activeVaultId === vaultId ? name : get().activeVaultName,
      });

      useToastStore
        .getState()
        .addToast(t('vault.success.renamed', { vaultName: name }), 'success', 5000);
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : t('vault.error.renameFailed');
      set({ isRenamingVault: false, vaultError: message });
      return false;
    }
  },

  /**
   * Sets a vault as the default vault in the registry.
   */
  setDefaultVault: async (vaultId: string) => {
    set({ isSettingDefaultVault: true, vaultError: null });
    try {
      if (!window.electron) {
        throw new Error(t('auth.error.ipcUnavailable'));
      }

      const result = await window.electron.vaults.setDefault(vaultId);

      if (!result.success) {
        set({
          isSettingDefaultVault: false,
          vaultError: result.error || t('vault.error.setDefaultFailed'),
        });
        return false;
      }

      // Reload vault list
      let updatedVaults: VaultRegistryEntry[] = [];
      try {
        const listResult = await window.electron.vaults.list();
        if (listResult.success) {
          updatedVaults = listResult.data;
        }
      } catch {
        // Non-critical
      }

      set({
        vaults: updatedVaults,
        isSettingDefaultVault: false,
        vaultError: null,
      });

      useToastStore.getState().addToast(t('vault.success.setDefault'), 'success', 5000);
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : t('vault.error.setDefaultFailed');
      set({ isSettingDefaultVault: false, vaultError: message });
      return false;
    }
  },

  /**
   * Creates an encrypted backup of a vault file.
   * Opens a save dialog, then copies the encrypted database and auth metadata
   * to the chosen location without decrypting the vault contents.
   */
  backupVault: async (vaultId: string) => {
    set({ isBackingUpVault: true, vaultError: null });
    try {
      if (!window.electron) {
        throw new Error(t('auth.error.ipcUnavailable'));
      }

      // Open save dialog
      const dialogResult = await window.electron.vaults.backupFileDialog(vaultId);
      if (!dialogResult.success || !dialogResult.data) {
        set({ isBackingUpVault: false });
        return false;
      }

      // Create the backup
      const result = await window.electron.vaults.backup({
        vaultId,
        filePath: dialogResult.data.filePath,
      });

      if (!result.success) {
        set({
          isBackingUpVault: false,
          vaultError: result.error || t('vault.error.backupFailed'),
        });
        return false;
      }

      set({ isBackingUpVault: false, vaultError: null });

      const { vaults } = get();
      const vaultName = resolveVaultName(vaults, vaultId) ?? vaultId;
      useToastStore
        .getState()
        .addToast(t('vault.success.backedUp', { vaultName }), 'success', 5000);
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : t('vault.error.backupFailed');
      set({ isBackingUpVault: false, vaultError: message });
      return false;
    }
  },

  /**
   * Restores a vault from a backup file.
   * Opens a file dialog to select the backup, validates it,
   * then registers the vault in the registry.
   *
   * If a vault with the same name exists, the caller should check
   * and prompt for a new name before calling this.
   */
  restoreVault: async (filePath: string, name: string) => {
    set({ isRestoringVault: true, vaultError: null });
    try {
      if (!window.electron) {
        throw new Error(t('auth.error.ipcUnavailable'));
      }

      const result = await window.electron.vaults.restore({ filePath, name });

      if (!result.success) {
        set({
          isRestoringVault: false,
          vaultError: result.error || t('vault.error.restoreFailed'),
        });
        return false;
      }

      // Reload vault list to include the restored vault
      let updatedVaults: VaultRegistryEntry[] = [];
      try {
        const listResult = await window.electron.vaults.list();
        if (listResult.success) {
          updatedVaults = listResult.data;
        }
      } catch {
        // Non-critical
      }

      // Select the restored vault so the user can unlock it
      const restoredVaultId = result.data?.vaultId ?? null;
      set({
        status: 'locked',
        activeVaultId: null,
        activeVaultName: null,
        selectedVaultId: restoredVaultId,
        vaults: updatedVaults,
        isRestoringVault: false,
        vaultError: null,
        ...deriveFlags('locked'),
      });

      useToastStore
        .getState()
        .addToast(t('vault.success.restored', { vaultName: name }), 'success', 5000);
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : t('vault.error.restoreFailed');
      set({ isRestoringVault: false, vaultError: message });
      return false;
    }
  },

  clearError: () => set({ error: null }),
  clearVaultError: () => set({ vaultError: null }),
}));
