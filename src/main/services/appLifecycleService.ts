import { app, BrowserWindow } from 'electron';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { atomicWriteFile } from '../database/connection';
import type { AppLifecyclePreferences, AppLocale } from '../../shared/types';

/**
 * App-level background lifecycle preferences (Fase 2).
 *
 * Stored in `{userData}/app-preferences.json` so the main process can
 * honor them before any vault is unlocked (window close / autostart).
 * The file contains ONLY three non-sensitive booleans and the UI locale —
 * never key material, credentials, or vault paths.
 */

export const DEFAULT_LIFECYCLE_PREFERENCES: AppLifecyclePreferences = {
  closeToTray: true,
  startMinimized: false,
  launchAtStartup: false,
  locale: 'en',
  contentProtection: true,
  concealClipboard: true,
};

const LINUX_AUTOSTART_FILE_NAME = 'securepass-manager.desktop';

function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean';
}

/** Strictly accept only the supported UI locales. */
export function isSupportedLocale(value: unknown): value is AppLocale {
  return value === 'en' || value === 'id';
}

/**
 * Strictly parse an unknown value into lifecycle preferences. Each key
 * falls back to its default unless the stored value is a real boolean.
 */
export function parseLifecyclePreferences(raw: unknown): AppLifecyclePreferences {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_LIFECYCLE_PREFERENCES };
  }
  const obj = raw as Record<string, unknown>;
  return {
    closeToTray: isBoolean(obj.closeToTray)
      ? obj.closeToTray
      : DEFAULT_LIFECYCLE_PREFERENCES.closeToTray,
    startMinimized: isBoolean(obj.startMinimized)
      ? obj.startMinimized
      : DEFAULT_LIFECYCLE_PREFERENCES.startMinimized,
    launchAtStartup: isBoolean(obj.launchAtStartup)
      ? obj.launchAtStartup
      : DEFAULT_LIFECYCLE_PREFERENCES.launchAtStartup,
    locale: isSupportedLocale(obj.locale) ? obj.locale : DEFAULT_LIFECYCLE_PREFERENCES.locale,
    contentProtection: isBoolean(obj.contentProtection)
      ? obj.contentProtection
      : DEFAULT_LIFECYCLE_PREFERENCES.contentProtection,
    concealClipboard: isBoolean(obj.concealClipboard)
      ? obj.concealClipboard
      : DEFAULT_LIFECYCLE_PREFERENCES.concealClipboard,
  };
}

/** Keep only genuine boolean entries from an untrusted partial patch. */
export function sanitizeLifecyclePreferencePatch(
  patch: Partial<AppLifecyclePreferences>,
): Partial<AppLifecyclePreferences> {
  const sanitized: Partial<AppLifecyclePreferences> = {};
  if (isBoolean(patch.closeToTray)) sanitized.closeToTray = patch.closeToTray;
  if (isBoolean(patch.startMinimized)) sanitized.startMinimized = patch.startMinimized;
  if (isBoolean(patch.launchAtStartup)) sanitized.launchAtStartup = patch.launchAtStartup;
  if (isSupportedLocale(patch.locale)) sanitized.locale = patch.locale;
  if (isBoolean(patch.contentProtection)) sanitized.contentProtection = patch.contentProtection;
  if (isBoolean(patch.concealClipboard)) sanitized.concealClipboard = patch.concealClipboard;
  return sanitized;
}

/**
 * Dev/E2E escape hatch for screen-capture protection. Only honored when the
 * explicit env var is set AND the app is not a packaged production build.
 */
export function shouldDisableContentProtectionForDevOrTest(): boolean {
  if (process.env.SECURE_PASS_DISABLE_CONTENT_PROTECTION !== '1') return false;
  if (app?.isPackaged === true && !process.env.VITE_DEV_SERVER_URL) return false;
  return Boolean(
    !!process.env.VITE_DEV_SERVER_URL ||
    app?.isPackaged !== true ||
    process.env.NODE_ENV === 'test',
  );
}

/** Best-effort content protection toggle for a single window. */
export function applyContentProtection(win: BrowserWindow | null, enabled: boolean): void {
  if (!win || win.isDestroyed()) return;
  const effective = enabled && !shouldDisableContentProtectionForDevOrTest();
  try {
    win.setContentProtection(effective);
  } catch {
    // Best-effort: beberapa window manager Linux tidak mendukung flag ini.
  }
}

/** Apply content protection to every live BrowserWindow (live toggle). */
export function applyContentProtectionToAllWindows(enabled: boolean): void {
  try {
    const windows = BrowserWindow?.getAllWindows?.() ?? [];
    for (const win of windows) {
      applyContentProtection(win, enabled);
    }
  } catch {
    // Best-effort: never throw into IPC handlers.
  }
}

export function getLifecyclePreferencesPath(): string {
  const userDataPath = app?.getPath?.('userData') ?? join(process.cwd(), 'data');
  return join(userDataPath, 'app-preferences.json');
}

/** Read preferences from disk; defaults when missing or corrupt. */
export function readLifecyclePreferences(): AppLifecyclePreferences {
  try {
    const raw = readFileSync(getLifecyclePreferencesPath(), 'utf-8');
    return parseLifecyclePreferences(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_LIFECYCLE_PREFERENCES };
  }
}

/**
 * Read preferences with `launchAtStartup` corrected from the actual OS
 * login-item state (Windows/macOS), so the UI reflects reality.
 */
export function readEffectiveLifecyclePreferences(): AppLifecyclePreferences {
  const prefs = readLifecyclePreferences();
  try {
    if (process.platform === 'win32' || process.platform === 'darwin') {
      return { ...prefs, launchAtStartup: app.getLoginItemSettings().openAtLogin };
    }
  } catch {
    // Fall back to the stored preferences.
  }
  return prefs;
}

/** Atomically persist sanitized preferences; returns what was written. */
export function writeLifecyclePreferences(prefs: AppLifecyclePreferences): AppLifecyclePreferences {
  const sanitized = parseLifecyclePreferences(prefs);
  atomicWriteFile(
    getLifecyclePreferencesPath(),
    Buffer.from(`${JSON.stringify(sanitized, null, 2)}\n`, 'utf-8'),
  );
  return sanitized;
}

export function getLinuxAutostartFilePath(homeDir: string = homedir()): string {
  return join(homeDir, '.config', 'autostart', LINUX_AUTOSTART_FILE_NAME);
}

function syncLinuxAutostart(prefs: AppLifecyclePreferences): void {
  const filePath = getLinuxAutostartFilePath();

  if (!prefs.launchAtStartup) {
    try {
      if (existsSync(filePath)) {
        unlinkSync(filePath);
      }
    } catch {
      // Best-effort removal.
    }
    return;
  }

  const execPath = app?.getPath?.('exe') ?? process.execPath;
  const execLine = prefs.startMinimized ? `"${execPath}" --hidden` : `"${execPath}"`;
  const content = [
    '[Desktop Entry]',
    'Type=Application',
    'Version=1.0',
    'Name=SecurePass Manager',
    'Comment=SecurePass Manager',
    `Exec=${execLine}`,
    'Icon=securepass-manager',
    'Terminal=false',
    'Categories=Utility;',
    'X-GNOME-Autostart-enabled=true',
    '',
  ].join('\n');

  atomicWriteFile(filePath, Buffer.from(content, 'utf-8'));
}

/**
 * Apply the launch-at-startup preference to the OS. Windows/macOS go
 * through Electron's login-item API; Linux writes/removes an XDG
 * autostart entry. Best-effort: never throws into callers.
 */
export function syncLoginItemSettings(prefs: AppLifecyclePreferences): void {
  try {
    if (process.platform === 'win32' || process.platform === 'darwin') {
      app.setLoginItemSettings({
        openAtLogin: prefs.launchAtStartup,
        openAsHidden: prefs.startMinimized,
        args: prefs.startMinimized ? ['--hidden'] : [],
      });
      return;
    }

    if (process.platform === 'linux') {
      syncLinuxAutostart(prefs);
    }
  } catch {
    // OS startup integration is best-effort (e.g. read-only home dir).
  }
}
