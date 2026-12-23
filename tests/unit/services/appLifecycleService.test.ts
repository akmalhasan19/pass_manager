import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Fase 2 / Sub-Task 2.4.1 — App lifecycle preferences service:
 * defaults, atomic persistence (only 3 non-sensitive booleans on disk),
 * corrupt-file fallback, and OS login-item sync per platform.
 */

const testDataDir = join(process.cwd(), 'test-data', 'app-lifecycle-service');
const fakeHomeDir = join(testDataDir, 'home');

const hoisted = vi.hoisted(() => ({
  setLoginItemSettings: vi.fn(),
  getLoginItemSettings: vi.fn(),
  getAllWindows: vi.fn(),
}));

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: (name: string) => {
      if (name === 'userData') return testDataDir;
      if (name === 'exe') return join(testDataDir, 'securepass-manager');
      throw new Error(`Unexpected Electron path request: ${name}`);
    },
    setLoginItemSettings: hoisted.setLoginItemSettings,
    getLoginItemSettings: hoisted.getLoginItemSettings,
  },
  BrowserWindow: {
    getAllWindows: hoisted.getAllWindows,
  },
}));

vi.mock('@main/database/connection', () => ({
  atomicWriteFile: (targetPath: string, data: Buffer) => {
    mkdirSync(dirname(targetPath), { recursive: true });
    const tempPath = `${targetPath}.tmp-test`;
    writeFileSync(tempPath, data);
    renameSync(tempPath, targetPath);
  },
}));

import {
  applyContentProtection,
  applyContentProtectionToAllWindows,
  DEFAULT_LIFECYCLE_PREFERENCES,
  getLifecyclePreferencesPath,
  getLinuxAutostartFilePath,
  isSupportedLocale,
  parseLifecyclePreferences,
  readEffectiveLifecyclePreferences,
  readLifecyclePreferences,
  sanitizeLifecyclePreferencePatch,
  shouldDisableContentProtectionForDevOrTest,
  syncLoginItemSettings,
  writeLifecyclePreferences,
} from '@main/services/appLifecycleService';

const originalPlatform = process.platform;
const originalUserProfile = process.env.USERPROFILE;
const originalHome = process.env.HOME;

function setPlatform(value: string): void {
  Object.defineProperty(process, 'platform', { value, configurable: true });
}

function restorePlatform(): void {
  Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
}

function restoreHomeEnv(): void {
  if (originalUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = originalUserProfile;
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
}

beforeEach(() => {
  rmSync(testDataDir, { recursive: true, force: true });
  mkdirSync(testDataDir, { recursive: true });
  hoisted.setLoginItemSettings.mockReset();
  hoisted.getLoginItemSettings.mockReset();
  hoisted.getLoginItemSettings.mockReturnValue({ openAtLogin: false });
  hoisted.getAllWindows.mockReset();
  hoisted.getAllWindows.mockReturnValue([]);
  delete process.env.SECURE_PASS_DISABLE_CONTENT_PROTECTION;
  delete process.env.VITE_DEV_SERVER_URL;
});

afterEach(() => {
  restorePlatform();
  restoreHomeEnv();
});

describe('appLifecycleService preferences persistence', () => {
  it('returns defaults when the preferences file is missing', () => {
    expect(readLifecyclePreferences()).toEqual(DEFAULT_LIFECYCLE_PREFERENCES);
  });

  it('round-trips preferences through disk with only the non-sensitive keys', () => {
    const written = writeLifecyclePreferences({
      closeToTray: false,
      startMinimized: true,
      launchAtStartup: true,
      locale: 'en',
      contentProtection: false,
      concealClipboard: true,
    });

    expect(written).toEqual({
      closeToTray: false,
      startMinimized: true,
      launchAtStartup: true,
      locale: 'en',
      contentProtection: false,
      concealClipboard: true,
    });
    expect(readLifecyclePreferences()).toEqual(written);

    // The file must never carry anything beyond the boolean flags + locale.
    const raw = JSON.parse(readFileSync(getLifecyclePreferencesPath(), 'utf-8')) as Record<
      string,
      unknown
    >;
    expect(Object.keys(raw).sort()).toEqual([
      'closeToTray',
      'concealClipboard',
      'contentProtection',
      'launchAtStartup',
      'locale',
      'startMinimized',
    ]);
    for (const [key, value] of Object.entries(raw)) {
      expect(typeof value).toBe(key === 'locale' ? 'string' : 'boolean');
    }
  });

  it('falls back to defaults for corrupt files and invalid values', () => {
    writeFileSync(getLifecyclePreferencesPath(), '{not json', 'utf-8');
    expect(readLifecyclePreferences()).toEqual(DEFAULT_LIFECYCLE_PREFERENCES);

    expect(parseLifecyclePreferences(null)).toEqual(DEFAULT_LIFECYCLE_PREFERENCES);
    expect(parseLifecyclePreferences('nope')).toEqual(DEFAULT_LIFECYCLE_PREFERENCES);
    expect(
      parseLifecyclePreferences({ closeToTray: 'yes', startMinimized: 1, launchAtStartup: true }),
    ).toEqual({
      closeToTray: true,
      startMinimized: false,
      launchAtStartup: true,
      locale: 'en',
      contentProtection: true,
      concealClipboard: true,
    });
  });

  it('defaults concealClipboard to true and stays backward-compatible with legacy files', () => {
    expect(DEFAULT_LIFECYCLE_PREFERENCES.concealClipboard).toBe(true);

    // Legacy app-preferences.json without the concealClipboard field.
    const legacy = parseLifecyclePreferences({
      closeToTray: false,
      startMinimized: true,
      launchAtStartup: false,
      locale: 'id',
      contentProtection: true,
    });
    expect(legacy.concealClipboard).toBe(true);

    expect(parseLifecyclePreferences({ concealClipboard: false }).concealClipboard).toBe(false);
    expect(parseLifecyclePreferences({ concealClipboard: 'no' }).concealClipboard).toBe(true);

    expect(sanitizeLifecyclePreferencePatch({ concealClipboard: false })).toEqual({
      concealClipboard: false,
    });
    expect(
      // @ts-expect-error runtime garbage must be dropped
      sanitizeLifecyclePreferencePatch({ concealClipboard: 'off' }),
    ).toEqual({});
  });

  it('defaults contentProtection to true and stays backward-compatible with legacy files', () => {
    expect(DEFAULT_LIFECYCLE_PREFERENCES.contentProtection).toBe(true);

    // Legacy app-preferences.json without the contentProtection field.
    const legacy = parseLifecyclePreferences({
      closeToTray: false,
      startMinimized: true,
      launchAtStartup: false,
      locale: 'id',
    });
    expect(legacy.contentProtection).toBe(true);

    expect(parseLifecyclePreferences({ contentProtection: false }).contentProtection).toBe(false);
    expect(parseLifecyclePreferences({ contentProtection: 'no' }).contentProtection).toBe(true);
  });

  it('sanitizes patches by keeping only genuine booleans and supported locales', () => {
    expect(
      sanitizeLifecyclePreferencePatch({
        closeToTray: false,
        // @ts-expect-error runtime garbage must be dropped
        startMinimized: 'hidden',
        launchAtStartup: true,
        locale: 'id',
        contentProtection: false,
        concealClipboard: false,
      }),
    ).toEqual({
      closeToTray: false,
      launchAtStartup: true,
      locale: 'id',
      contentProtection: false,
      concealClipboard: false,
    });

    expect(
      sanitizeLifecyclePreferencePatch({
        // @ts-expect-error runtime garbage must be dropped
        locale: 'fr',
        // @ts-expect-error runtime garbage must be dropped
        contentProtection: 'yes',
      }),
    ).toEqual({});
  });

  it('validates and persists the locale strictly', () => {
    expect(isSupportedLocale('en')).toBe(true);
    expect(isSupportedLocale('id')).toBe(true);
    expect(isSupportedLocale('fr')).toBe(false);
    expect(isSupportedLocale(undefined)).toBe(false);
    expect(isSupportedLocale(1)).toBe(false);

    expect(parseLifecyclePreferences({ locale: 'id' }).locale).toBe('id');
    expect(parseLifecyclePreferences({ locale: 'fr' }).locale).toBe('en');
    expect(parseLifecyclePreferences({ locale: 42 }).locale).toBe('en');

    const written = writeLifecyclePreferences({
      closeToTray: true,
      startMinimized: false,
      launchAtStartup: false,
      locale: 'id',
      contentProtection: true,
      concealClipboard: true,
    });
    expect(written.locale).toBe('id');
    expect(readLifecyclePreferences().locale).toBe('id');
  });

  it('reflects the actual OS login-item state in effective preferences', () => {
    setPlatform('win32');
    writeLifecyclePreferences({
      closeToTray: true,
      startMinimized: false,
      launchAtStartup: false,
      locale: 'en',
      contentProtection: true,
      concealClipboard: true,
    });
    hoisted.getLoginItemSettings.mockReturnValue({ openAtLogin: true });

    expect(readEffectiveLifecyclePreferences().launchAtStartup).toBe(true);
  });
});

describe('syncLoginItemSettings', () => {
  it('calls setLoginItemSettings with --hidden on Windows when startMinimized is on', () => {
    setPlatform('win32');

    syncLoginItemSettings({
      closeToTray: true,
      startMinimized: true,
      launchAtStartup: true,
      locale: 'en',
      contentProtection: true,
      concealClipboard: true,
    });

    expect(hoisted.setLoginItemSettings).toHaveBeenCalledWith({
      openAtLogin: true,
      openAsHidden: true,
      args: ['--hidden'],
    });
  });

  it('calls setLoginItemSettings without hidden args by default on macOS', () => {
    setPlatform('darwin');

    syncLoginItemSettings({
      closeToTray: true,
      startMinimized: false,
      launchAtStartup: false,
      locale: 'en',
      contentProtection: true,
      concealClipboard: true,
    });

    expect(hoisted.setLoginItemSettings).toHaveBeenCalledWith({
      openAtLogin: false,
      openAsHidden: false,
      args: [],
    });
  });

  it('writes and removes the XDG autostart entry on Linux without throwing', () => {
    setPlatform('linux');
    process.env.USERPROFILE = fakeHomeDir;
    process.env.HOME = fakeHomeDir;
    mkdirSync(fakeHomeDir, { recursive: true });

    const autostartPath = getLinuxAutostartFilePath(fakeHomeDir);
    expect(autostartPath).toBe(
      join(fakeHomeDir, '.config', 'autostart', 'securepass-manager.desktop'),
    );

    expect(() =>
      syncLoginItemSettings({
        closeToTray: true,
        startMinimized: true,
        launchAtStartup: true,
        locale: 'en',
        contentProtection: true,
        concealClipboard: true,
      }),
    ).not.toThrow();
    expect(existsSync(autostartPath)).toBe(true);
    expect(readFileSync(autostartPath, 'utf-8')).toContain('--hidden');

    expect(() =>
      syncLoginItemSettings({
        closeToTray: true,
        startMinimized: false,
        launchAtStartup: false,
        locale: 'en',
        contentProtection: true,
        concealClipboard: true,
      }),
    ).not.toThrow();
    expect(existsSync(autostartPath)).toBe(false);
  });
});

describe('content protection helpers', () => {
  function makeWindow(destroyed = false) {
    return {
      isDestroyed: vi.fn(() => destroyed),
      setContentProtection: vi.fn(),
    };
  }

  it('calls setContentProtection on live windows and respects the isDestroyed guard', () => {
    const live = makeWindow(false);
    const destroyed = makeWindow(true);

    applyContentProtection(live as never, true);
    expect(live.setContentProtection).toHaveBeenCalledWith(true);

    applyContentProtection(destroyed as never, true);
    expect(destroyed.setContentProtection).not.toHaveBeenCalled();

    applyContentProtection(null, true);
    expect(live.setContentProtection).toHaveBeenCalledTimes(1);
  });

  it('applies protection to all windows and swallows errors best-effort', () => {
    const throwing = {
      isDestroyed: () => false,
      setContentProtection: vi.fn(() => {
        throw new Error('unsupported');
      }),
    };
    const ok = makeWindow(false);
    hoisted.getAllWindows.mockReturnValue([throwing, ok]);

    expect(() => applyContentProtectionToAllWindows(false)).not.toThrow();
    expect(throwing.setContentProtection).toHaveBeenCalledWith(false);
    expect(ok.setContentProtection).toHaveBeenCalledWith(false);
  });

  it('honors the dev/test disable override only when the env var is set', () => {
    expect(shouldDisableContentProtectionForDevOrTest()).toBe(false);

    process.env.SECURE_PASS_DISABLE_CONTENT_PROTECTION = '1';
    expect(shouldDisableContentProtectionForDevOrTest()).toBe(true);

    const win = makeWindow(false);
    applyContentProtection(win as never, true);
    expect(win.setContentProtection).toHaveBeenCalledWith(false);

    delete process.env.SECURE_PASS_DISABLE_CONTENT_PROTECTION;
    const win2 = makeWindow(false);
    applyContentProtection(win2 as never, true);
    expect(win2.setContentProtection).toHaveBeenCalledWith(true);
  });
});
