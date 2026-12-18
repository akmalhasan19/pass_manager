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
}));

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => {
      if (name === 'userData') return testDataDir;
      if (name === 'exe') return join(testDataDir, 'securepass-manager');
      throw new Error(`Unexpected Electron path request: ${name}`);
    },
    setLoginItemSettings: hoisted.setLoginItemSettings,
    getLoginItemSettings: hoisted.getLoginItemSettings,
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
  DEFAULT_LIFECYCLE_PREFERENCES,
  getLifecyclePreferencesPath,
  getLinuxAutostartFilePath,
  isSupportedLocale,
  parseLifecyclePreferences,
  readEffectiveLifecyclePreferences,
  readLifecyclePreferences,
  sanitizeLifecyclePreferencePatch,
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
    });

    expect(written).toEqual({
      closeToTray: false,
      startMinimized: true,
      launchAtStartup: true,
      locale: 'en',
    });
    expect(readLifecyclePreferences()).toEqual(written);

    // The file must never carry anything beyond the 3 boolean flags + locale.
    const raw = JSON.parse(readFileSync(getLifecyclePreferencesPath(), 'utf-8')) as Record<
      string,
      unknown
    >;
    expect(Object.keys(raw).sort()).toEqual([
      'closeToTray',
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
    ).toEqual({ closeToTray: true, startMinimized: false, launchAtStartup: true, locale: 'en' });
  });

  it('sanitizes patches by keeping only genuine booleans and supported locales', () => {
    expect(
      sanitizeLifecyclePreferencePatch({
        closeToTray: false,
        // @ts-expect-error runtime garbage must be dropped
        startMinimized: 'hidden',
        launchAtStartup: true,
        locale: 'id',
      }),
    ).toEqual({ closeToTray: false, launchAtStartup: true, locale: 'id' });

    expect(
      sanitizeLifecyclePreferencePatch({
        // @ts-expect-error runtime garbage must be dropped
        locale: 'fr',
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
    });
    hoisted.getLoginItemSettings.mockReturnValue({ openAtLogin: true });

    expect(readEffectiveLifecyclePreferences().launchAtStartup).toBe(true);
  });
});

describe('syncLoginItemSettings', () => {
  it('calls setLoginItemSettings with --hidden on Windows when startMinimized is on', () => {
    setPlatform('win32');

    syncLoginItemSettings({ closeToTray: true, startMinimized: true, launchAtStartup: true });

    expect(hoisted.setLoginItemSettings).toHaveBeenCalledWith({
      openAtLogin: true,
      openAsHidden: true,
      args: ['--hidden'],
    });
  });

  it('calls setLoginItemSettings without hidden args by default on macOS', () => {
    setPlatform('darwin');

    syncLoginItemSettings({ closeToTray: true, startMinimized: false, launchAtStartup: false });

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
      syncLoginItemSettings({ closeToTray: true, startMinimized: true, launchAtStartup: true }),
    ).not.toThrow();
    expect(existsSync(autostartPath)).toBe(true);
    expect(readFileSync(autostartPath, 'utf-8')).toContain('--hidden');

    expect(() =>
      syncLoginItemSettings({ closeToTray: true, startMinimized: false, launchAtStartup: false }),
    ).not.toThrow();
    expect(existsSync(autostartPath)).toBe(false);
  });
});
