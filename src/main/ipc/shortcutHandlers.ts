/**
 * IPC Handlers for Global Shortcut Configuration
 *
 * Provides IPC channels for the renderer to:
 * - Get current shortcut bindings
 * - Update individual shortcut bindings
 * - Register/unregister all shortcuts
 * - React to shortcut actions (when main window is focused)
 *
 * @module ipc/shortcutHandlers
 */

import { ipcMain, BrowserWindow } from 'electron';
import { IPC_CHANNELS } from '../../shared/ipcChannels';
import {
  registerShortcuts,
  unregisterShortcuts,
  updateShortcutBinding,
  getShortcutBindings,
  setShortcutBindings,
  resetShortcutBindings,
  setVaultLockState,
  cleanupShortcutManager,
  type ShortcutAction,
  type ShortcutMap,
} from '../shortcuts/shortcutManager';
import { getActiveAuthVaultId } from './authHandlers';
import { ItemRepository } from '../database/repositories/ItemRepository';
import { getMasterKey } from './authHandlers';
import { decryptString } from '../crypto/encryption';
import { isDatabaseOpen, getDatabase } from '../database/connection';
import { writeToClipboard } from '../services/clipboardService';
import { getConfiguredClipboardAutoClearSeconds } from './settingsHandlers';
import { logger } from '../../shared/logger';
import { secureClearString } from '../../shared/secureMemory';
import { showQuickPicker, setQuickPickerVaultState } from '../quickPicker/quickPickerManager';

// ---------------------------------------------------------------------------
// Singleton repository
// ---------------------------------------------------------------------------

const itemRepo = new ItemRepository();

// ---------------------------------------------------------------------------
// Persisted shortcut bindings (settings table, key: globalShortcuts)
// ---------------------------------------------------------------------------

const GLOBAL_SHORTCUTS_SETTING_KEY = 'globalShortcuts';

/**
 * Find another action already bound to `accelerator`, if any.
 * Rebinding an action to its own current accelerator is not a conflict.
 * Pure helper (exported for tests).
 */
export function findShortcutConflict(
  bindings: ShortcutMap,
  action: string,
  accelerator: string,
): ShortcutAction | null {
  for (const [other, bound] of Object.entries(bindings) as [ShortcutAction, string][]) {
    if (other !== action && bound === accelerator) {
      return other;
    }
  }
  return null;
}

function readSettingsValue(key: string): string | null {
  if (!isDatabaseOpen()) {
    return null;
  }
  try {
    const db = getDatabase();
    if (!db) {
      return null;
    }
    const stmt = db.prepare('SELECT value FROM settings WHERE key = ?');
    try {
      stmt.bind([key]);
      if (!stmt.step()) {
        return null;
      }
      return String((stmt.getAsObject() as { value: string }).value);
    } finally {
      stmt.free();
    }
  } catch {
    return null;
  }
}

/**
 * Load persisted shortcut bindings into the shortcut manager.
 * Invalid JSON or invalid entries are ignored (manager validates each entry).
 * Called on unlock, before shortcuts are registered.
 */
export function loadPersistedShortcutBindings(): void {
  const raw = readSettingsValue(GLOBAL_SHORTCUTS_SETTING_KEY);
  if (!raw) {
    return;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<ShortcutMap>;
    if (parsed && typeof parsed === 'object') {
      setShortcutBindings(parsed);
    }
  } catch {
    logger.warn('Ignoring invalid persisted globalShortcuts setting');
  }
}

/**
 * Persist the current shortcut bindings to the settings table.
 * Called after a successful binding update.
 */
export function persistShortcutBindingsToSettings(): void {
  if (!isDatabaseOpen()) {
    return;
  }
  try {
    const db = getDatabase();
    if (!db) {
      return;
    }
    db.run(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      [GLOBAL_SHORTCUTS_SETTING_KEY, JSON.stringify(getShortcutBindings())],
    );
  } catch (err) {
    logger.error('Failed to persist shortcut bindings', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Delete the persisted shortcut bindings override from the settings table.
 * Called when bindings are reset to defaults.
 */
export function deletePersistedShortcutBindings(): void {
  if (!isDatabaseOpen()) {
    return;
  }
  try {
    const db = getDatabase();
    if (!db) {
      return;
    }
    db.run('DELETE FROM settings WHERE key = ?', [GLOBAL_SHORTCUTS_SETTING_KEY]);
  } catch (err) {
    logger.error('Failed to delete persisted shortcut bindings', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// ---------------------------------------------------------------------------
// Shortcut action handlers (triggered when window is NOT focused)
// ---------------------------------------------------------------------------

/**
 * Handle a COPY_PASSWORD shortcut action.
 * If multiple items with passwords exist, show the quick picker overlay
 * so the user can choose. If only one exists, copy it directly.
 */
function handleCopyPasswordShortcut(): void {
  if (getActiveAuthVaultId() && isDatabaseOpen()) {
    const masterKey = getMasterKey();
    if (!masterKey) return;

    try {
      const allItems = itemRepo.getAll();
      const sorted = [...allItems]
        .filter((item) => item.passwordEncrypted)
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));

      if (sorted.length === 0) return;

      // If multiple candidates exist, show quick picker for user to choose
      if (sorted.length > 1) {
        showQuickPicker();
        return;
      }

      // Single item — copy directly
      const item = sorted[0]!;
      const passwordBuf = Buffer.from(item.passwordEncrypted!);
      try {
        const plaintext = decryptString(passwordBuf, masterKey);
        writeToClipboard(plaintext, {
          type: 'password',
          clearAfterSeconds: getConfiguredClipboardAutoClearSeconds(),
          showToast: true,
        });
        secureClearString(plaintext);
        logger.info('Global shortcut: password copied to clipboard', {
          itemId: item.id,
          title: item.title,
        });
      } finally {
        secureClearString(passwordBuf as unknown as string);
      }
    } catch (err) {
      logger.error('Global shortcut: failed to copy password', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/**
 * Handle a COPY_USERNAME shortcut action.
 * If multiple items with usernames exist, show the quick picker overlay
 * so the user can choose. If only one exists, copy it directly.
 */
function handleCopyUsernameShortcut(): void {
  if (getActiveAuthVaultId() && isDatabaseOpen()) {
    const masterKey = getMasterKey();
    if (!masterKey) return;

    try {
      const allItems = itemRepo.getAll();
      const sorted = [...allItems]
        .filter((item) => item.username)
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));

      if (sorted.length === 0) return;

      // If multiple candidates exist, show quick picker for user to choose
      if (sorted.length > 1) {
        showQuickPicker();
        return;
      }

      // Single item — copy directly
      const item = sorted[0]!;
      writeToClipboard(item.username ?? '', {
        type: 'username',
        clearAfterSeconds: getConfiguredClipboardAutoClearSeconds(),
        showToast: true,
      });
      logger.info('Global shortcut: username copied to clipboard', {
        itemId: item.id,
        title: item.title,
      });
    } catch (err) {
      logger.error('Global shortcut: failed to copy username', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/**
 * Handle a LOCK_VAULT shortcut action.
 * Locks the vault immediately from anywhere.
 */
function handleLockVaultShortcut(): void {
  if (getActiveAuthVaultId()) {
    // Import and call lock logic. Lazy require avoids a circular import
    // with authHandlers at module load time.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { lockCurrentVault } = require('./authHandlers');
    lockCurrentVault();
    setVaultLockState(true);

    // Notify all windows
    BrowserWindow.getAllWindows().forEach((win) => {
      if (!win.isDestroyed()) {
        win.webContents.send(IPC_CHANNELS.SHORTCUT_ACTION, {
          action: 'LOCK_VAULT',
        });
      }
    });

    logger.info('Global shortcut: vault locked');
  }
}

// ---------------------------------------------------------------------------
// Shortcut handler router
// ---------------------------------------------------------------------------

/**
 * Route a global shortcut action to the appropriate handler.
 * This is called when the main window is NOT focused.
 */
export function handleGlobalShortcutAction(action: ShortcutAction): void {
  switch (action) {
    case 'COPY_PASSWORD':
      handleCopyPasswordShortcut();
      break;
    case 'COPY_USERNAME':
      handleCopyUsernameShortcut();
      break;
    case 'LOCK_VAULT':
      handleLockVaultShortcut();
      break;
    case 'QUICK_PICKER':
      showQuickPicker();
      break;
    default:
      logger.warn('Unknown global shortcut action', { action });
  }
}

// ---------------------------------------------------------------------------
// IPC handler registration
// ---------------------------------------------------------------------------

/**
 * Register all IPC handlers for global shortcut configuration.
 */
export function registerShortcutHandlers(): void {
  // Get current shortcut bindings
  ipcMain.handle(IPC_CHANNELS.SHORTCUT_GET_BINDINGS, () => {
    return {
      success: true,
      data: getShortcutBindings(),
    };
  });

  // Update a single shortcut binding (validates conflicts, persists on success)
  ipcMain.handle(
    IPC_CHANNELS.SHORTCUT_UPDATE_BINDING,
    (_event, { action, accelerator }: { action: ShortcutAction; accelerator: string }) => {
      const bindings = getShortcutBindings();
      if (!(action in bindings)) {
        return { valid: false, error: 'Unknown shortcut action.' };
      }
      const conflictWith = findShortcutConflict(bindings, action, accelerator);
      if (conflictWith) {
        return { valid: false, error: `Shortcut is already assigned to ${conflictWith}.` };
      }
      const result = updateShortcutBinding(action, accelerator);
      if (result.valid) {
        persistShortcutBindingsToSettings();
      }
      return result;
    },
  );

  // Register all shortcuts with the given handler
  ipcMain.handle(IPC_CHANNELS.SHORTCUT_REGISTER, () => {
    const registered = registerShortcuts(handleGlobalShortcutAction);
    return { success: registered };
  });

  // Unregister all shortcuts
  ipcMain.handle(IPC_CHANNELS.SHORTCUT_UNREGISTER, () => {
    unregisterShortcuts();
    return { success: true };
  });

  // Update vault lock state (called from auth handlers)
  ipcMain.handle(IPC_CHANNELS.SHORTCUT_ENABLED_STATE, (_event, { locked }: { locked: boolean }) => {
    setVaultLockState(locked);
    // Keep the Quick Picker overlay's vault-locked gate in sync with the
    // renderer's unlock/lock transitions (previously only the tray lock
    // path updated it, leaving the overlay permanently "locked").
    setQuickPickerVaultState(locked);
    if (locked) {
      unregisterShortcuts();
    } else {
      // Restore the user's persisted bindings before registering.
      loadPersistedShortcutBindings();
      registerShortcuts(handleGlobalShortcutAction);
    }
    return { success: true };
  });

  // Reset all shortcut bindings to defaults and drop the persisted override
  ipcMain.handle(IPC_CHANNELS.SHORTCUT_RESET_DEFAULTS, () => {
    resetShortcutBindings();
    deletePersistedShortcutBindings();
    return { success: true, data: getShortcutBindings() };
  });

  logger.info('Shortcut IPC handlers registered');
}

/**
 * Cleanup shortcut handlers and resources.
 */
export function cleanupShortcutHandlers(): void {
  ipcMain.removeHandler(IPC_CHANNELS.SHORTCUT_GET_BINDINGS);
  ipcMain.removeHandler(IPC_CHANNELS.SHORTCUT_UPDATE_BINDING);
  ipcMain.removeHandler(IPC_CHANNELS.SHORTCUT_REGISTER);
  ipcMain.removeHandler(IPC_CHANNELS.SHORTCUT_UNREGISTER);
  ipcMain.removeHandler(IPC_CHANNELS.SHORTCUT_ENABLED_STATE);
  ipcMain.removeHandler(IPC_CHANNELS.SHORTCUT_RESET_DEFAULTS);
  cleanupShortcutManager();
}
