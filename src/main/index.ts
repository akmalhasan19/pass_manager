import { app, BrowserWindow, ipcMain, session, powerMonitor, Notification } from 'electron';
import { join } from 'node:path';
import { registerAuthHandlers, clearKeys } from './ipc/authHandlers';
import { registerFolderHandlers } from './ipc/folderHandlers';
import { registerTrashHandlers } from './ipc/trashHandlers';
import { registerItemHandlers } from './ipc/itemHandlers';
import { registerOtpHandlers } from './ipc/otpHandlers';
import { registerSearchHandlers } from './ipc/searchHandlers';
import { registerFileHandlers, purgeTempDirectorySecurely } from './ipc/fileHandlers';
import { registerCoverHandlers } from './ipc/coverHandlers';
import { registerSettingsHandlers } from './ipc/settingsHandlers';
import { registerHealthHandlers } from './ipc/healthHandlers';
import { registerImportHandlers } from './ipc/importHandlers';
import { registerExportHandlers } from './ipc/exportHandlers';
import { registerVaultHandlers } from './ipc/vaultHandlers';
import { registerBackupHandlers } from './ipc/backupHandlers';
import { registerWebDavHandlers } from './ipc/webdavHandlers';
import { cancelPendingWebDavSync } from './services/webdavSyncService';
import { registerShortcutHandlers, cleanupShortcutHandlers } from './ipc/shortcutHandlers';
import { registerQuickPickerHandlers, cleanupQuickPickerHandlers } from './ipc/quickPickerHandlers';
import { registerClipboardHandlers, cleanupClipboardHandlers } from './ipc/clipboardHandlers';
import { registerExtensionHandlers } from './ipc/extensionHandlers';
import { registerAuditHandlers } from './ipc/auditHandlers';
import { clearPreUnlockAuditBuffer } from './services/auditLogService';
import { flushAndClearUsageTracking } from './services/usageTrackingService';
import {
  initializeQuickPicker,
  cleanupQuickPicker,
  updateTrayMenu,
} from './quickPicker/quickPickerManager';
import { applyContentProtection, readLifecyclePreferences } from './services/appLifecycleService';
import { handleOsLockTrigger, stopAutoLockWatchdog } from './services/autoLockService';
import { stopVaultSyncWatcher } from './services/vaultSyncWatcher';
import {
  initAutoUpdater,
  checkForUpdates,
  downloadUpdate,
  quitAndInstall,
  disposeAutoUpdater,
  setOnBeforeQuitAndInstall,
} from './ipc/updateHandlers';
import { IPC_CHANNELS } from '../shared/ipcChannels';
import {
  isNativeMessagingMode,
  startNativeMessagingListener,
  stopNativeMessagingListener,
} from './native-host/listener';
import {
  startWebSocketFallbackServer,
  startDiscoveryServer,
  stopWebSocketFallbackServer,
} from './native-host/websocketServer';
import { handleExtensionRequest } from './services/extensionService';
import { logger } from '../shared/logger';

const isDev = !!process.env.VITE_DEV_SERVER_URL;

let mainWindow: BrowserWindow | null = null;

/** Set on `before-quit` so close-to-tray never blocks a real quit. */
let isQuitting = false;

let hasNotifiedMinimizedToTray = false;

/** Show a one-time-per-session OS notification that the app keeps running in the tray. */
function notifyMinimizedToTrayOnce(): void {
  if (hasNotifiedMinimizedToTray) {
    return;
  }
  hasNotifiedMinimizedToTray = true;
  try {
    if (Notification.isSupported()) {
      new Notification({
        title: 'SecurePass Manager',
        body: 'SecurePass Manager is still running in the system tray. Click the tray icon to open it.',
      }).show();
    }
  } catch {
    // OS notifications are best-effort.
  }
}

function createWindow(): void {
  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    show: false,
    frame: false,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      sandbox: true,
      spellcheck: false,
      // SECURITY: Disable DevTools in production to prevent inspection of
      // sensitive data, memory dumps, and runtime manipulation.
      devTools: isDev,
    },
  });

  // SECURITY: Hide the window from screen capture / screen sharing before
  // it is ever shown (default on; toggle persisted in app-preferences).
  applyContentProtection(win, readLifecyclePreferences().contentProtection);

  // SECURITY: Block keyboard shortcuts that open DevTools in production.
  // Prevents F12, Ctrl+Shift+I (Cmd+Option+I on macOS), and Ctrl+Shift+J
  // from opening DevTools in packaged builds.
  if (!isDev) {
    win.webContents.on('before-input-event', (_event, input) => {
      const isF12 = input.key === 'F12';
      const isCtrlShiftI =
        input.key === 'I' && input.control && input.shift && !input.alt && !input.meta;
      const isCmdOptionI =
        input.key === 'I' && input.meta && input.alt && !input.control && !input.shift;
      const isCtrlShiftJ =
        input.key === 'J' && input.control && input.shift && !input.alt && !input.meta;
      const isCmdOptionJ =
        input.key === 'J' && input.meta && input.alt && !input.control && !input.shift;

      if (isF12 || isCtrlShiftI || isCmdOptionI || isCtrlShiftJ || isCmdOptionJ) {
        _event.preventDefault();
      }
    });
  }

  if (isDev) {
    win.loadURL(process.env.VITE_DEV_SERVER_URL!);
    win.webContents.openDevTools({ mode: 'detach' });
  } else {
    win.loadFile(join(__dirname, '../../dist/index.html'));
  }

  win.once('ready-to-show', () => {
    // Start minimized (autostart --hidden or the startMinimized
    // preference): stay in the tray instead of showing the window.
    if (process.argv.includes('--hidden') || readLifecyclePreferences().startMinimized) {
      return;
    }
    win.show();
  });

  // Minimize-to-tray on close: hide instead of quitting so the tray,
  // quick picker, shortcuts, and extension server keep running.
  win.on('close', (event) => {
    if (!isQuitting && readLifecyclePreferences().closeToTray) {
      event.preventDefault();
      win.hide();
      updateTrayMenu();
      notifyMinimizedToTrayOnce();
    }
  });

  win.on('closed', () => {
    mainWindow = null;
  });

  mainWindow = win;

  // Initialize auto-updater. The hook marks the session as quitting so
  // `quitAndInstall()` is never swallowed by the close-to-tray handler.
  setOnBeforeQuitAndInstall(() => {
    isQuitting = true;
    // Persist buffered local usage stats before keys are wiped.
    flushAndClearUsageTracking();
  });
  initAutoUpdater(win);
}

function setCSP(): void {
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const csp = [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "font-src 'self' data:",
      "connect-src 'self' ws: http://localhost:*",
      // Allow in-memory PDF attachment previews (blob: ObjectURLs) only;
      // no 'unsafe-eval' is introduced for this.
      "frame-src 'self' blob:",
      "object-src 'self' blob:",
      "frame-ancestors 'none'",
      "form-action 'none'",
      "base-uri 'self'",
    ].join('; ');

    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [csp],
      },
    });
  });
}

function registerAllHandlers(): void {
  registerAuthHandlers();
  registerFolderHandlers();
  registerTrashHandlers();
  registerItemHandlers();
  registerOtpHandlers();
  registerSearchHandlers();
  registerFileHandlers();
  registerCoverHandlers();
  registerSettingsHandlers();
  registerHealthHandlers();
  registerImportHandlers();
  registerExportHandlers();
  registerVaultHandlers();
  registerBackupHandlers();
  registerWebDavHandlers();
  registerShortcutHandlers();
  registerQuickPickerHandlers();
  registerClipboardHandlers();
  registerExtensionHandlers();
  registerAuditHandlers();

  // Auto-updater IPC handlers
  ipcMain.handle(IPC_CHANNELS.CHECK_FOR_UPDATES, async () => {
    return await checkForUpdates();
  });

  ipcMain.handle(IPC_CHANNELS.DOWNLOAD_UPDATE, async () => {
    await downloadUpdate();
  });

  ipcMain.handle(IPC_CHANNELS.QUIT_AND_INSTALL, () => {
    quitAndInstall();
  });

  // Power monitor events → lock deterministically in the Main Process first,
  // then notify the renderer (AUTH_LOCKED is sent by the lock callback; the
  // legacy power-monitor DOM events are still forwarded for existing listeners).
  powerMonitor.on('lock-screen', () => {
    cancelPendingWebDavSync();
    handleOsLockTrigger('os_lock_screen');
    mainWindow?.webContents.send(IPC_CHANNELS.POWER_MONITOR_LOCK_SCREEN);
  });

  powerMonitor.on('suspend', () => {
    cancelPendingWebDavSync();
    handleOsLockTrigger('os_suspend');
    mainWindow?.webContents.send(IPC_CHANNELS.POWER_MONITOR_SUSPEND);
  });

  // Window control handlers
  ipcMain.handle(IPC_CHANNELS.WINDOW_MINIMIZE, () => {
    mainWindow?.minimize();
  });

  ipcMain.handle(IPC_CHANNELS.WINDOW_MAXIMIZE, () => {
    if (mainWindow?.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow?.maximize();
    }
  });

  ipcMain.handle(IPC_CHANNELS.WINDOW_CLOSE, () => {
    mainWindow?.close();
  });

  ipcMain.handle(IPC_CHANNELS.WINDOW_IS_MAXIMIZED, () => {
    return mainWindow?.isMaximized() ?? false;
  });
}

const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();
      updateTrayMenu();
    }
  });

  app.whenReady().then(() => {
    // SECURITY: Wipe plaintext temp/ leftovers from a previous session
    // (e.g. after a crash) before anything else starts.
    purgeTempDirectorySecurely();

    // If launched as a native messaging host (stdin is a pipe), start the
    // native messaging listener and skip the normal Electron GUI flow.
    if (isNativeMessagingMode()) {
      logger.info('App launched in native messaging mode');
      startNativeMessagingListener({
        onRequest: handleExtensionRequest,
      }).catch((err) => {
        logger.error('Native messaging listener failed', {
          cause: err instanceof Error ? err.message : String(err),
        });
        app.quit();
      });
      return;
    }

    // Start WebSocket fallback server for browser extension communication
    // This allows the extension to connect even when Native Messaging is unavailable
    startWebSocketFallbackServer({
      onRequest: handleExtensionRequest,
      onPairingRequest: (request) => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        mainWindow.webContents.send(IPC_CHANNELS.EXTENSION_PAIRING_REQUEST, request);
      },
      onPairingResolved: (event) => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        mainWindow.webContents.send(IPC_CHANNELS.EXTENSION_PAIRING_RESOLVED, event);
      },
    })
      .then((wsPort) => {
        logger.info('WebSocket fallback server started', { wsPort });
        // Start the discovery server on the fixed port for extension discovery
        return startDiscoveryServer();
      })
      .then((discoveryPort) => {
        logger.info('WebSocket discovery server started', { discoveryPort });
      })
      .catch((err) => {
        logger.warn('Failed to start WebSocket fallback server (non-fatal)', {
          error: err instanceof Error ? err.message : String(err),
        });
      });

    setCSP();
    registerAllHandlers();
    createWindow();
    initializeQuickPicker();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      }
    });
  });

  app.on('before-quit', () => {
    // Real quit: let the main window actually close (no tray minimize).
    isQuitting = true;
    // Persist buffered local usage stats before keys are wiped.
    flushAndClearUsageTracking();
    // SECURITY: Wipe plaintext temp/ leftovers before the process exits
    purgeTempDirectorySecurely();
    // Release the portable vault file watcher before exit.
    stopVaultSyncWatcher();
    // Cancel any debounced WebDAV auto-sync timer before tearing down.
    cancelPendingWebDavSync();
    // Stop the auto-lock watchdog before tearing down.
    stopAutoLockWatchdog();
    // SECURITY: Wipe RAM-buffered pre-unlock audit events before exit.
    clearPreUnlockAuditBuffer();
    // SECURITY: Wipe decryption keys from memory before process exits
    clearKeys();
    cleanupClipboardHandlers();
    cleanupShortcutHandlers();
    cleanupQuickPickerHandlers();
    cleanupQuickPicker();
    disposeAutoUpdater();
    stopWebSocketFallbackServer();
    // Stop native messaging listener if running (sends HOST_SHUTDOWN notification)
    if (isNativeMessagingMode()) {
      stopNativeMessagingListener();
    }
    mainWindow = null;
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
