import { ipcMain } from 'electron';
import { IPC_CHANNELS } from '../../shared/ipcChannels';
import {
  AUTO_BACKUP_DEFAULTS,
  CLIPBOARD_DEFAULTS,
  DEFAULT_AUTO_LOCK_TIME,
  PASSPHRASE_DEFAULTS,
  USAGE_TRACKING_CONFIG,
} from '../../shared/constants';
import { updateAutoLockDuration } from '../services/autoLockService';
import { isDatabaseOpen, getDatabase } from '../database/connection';
import {
  applyContentProtectionToAllWindows,
  parseLifecyclePreferences,
  readEffectiveLifecyclePreferences,
  readLifecyclePreferences,
  sanitizeLifecyclePreferencePatch,
  syncLoginItemSettings,
  writeLifecyclePreferences,
} from '../services/appLifecycleService';
import type { AppLifecyclePreferences } from '../../shared/types';

/**
 * Parse a stored `clipboardAutoClearSeconds` settings value.
 *
 * Returns `null` when auto-clear is disabled (`0`), the parsed duration in
 * seconds otherwise, and the default (45s) when the stored value is
 * missing or invalid. The result maps directly onto
 * `ClipboardWriteOptions.clearAfterSeconds`.
 */
export function parseClipboardAutoClearSecondsSetting(
  raw: string | null | undefined,
): number | null {
  if (raw === null || raw === undefined || raw === '') {
    return CLIPBOARD_DEFAULTS.AUTO_CLEAR_SECONDS;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return CLIPBOARD_DEFAULTS.AUTO_CLEAR_SECONDS;
  }
  return parsed === 0 ? null : parsed;
}

/** Settings added in Schema v5 (Auto-Backup & Deep Search), keyed by setting name. */
export const VAULT_HARDENING_SETTINGS_KEYS = [
  'autoBackupEnabled',
  'autoBackupFrequency',
  'autoBackupMaxSnapshots',
  'autoBackupDir',
  'searchIncludeNotes',
  'searchIncludeCustomFields',
] as const;

export type VaultHardeningSettingsKey = (typeof VAULT_HARDENING_SETTINGS_KEYS)[number];

/** Settings added in Schema v6 (Background Lifecycle & Passphrase Generator). */
export const SCHEMA_V6_SETTINGS_KEYS = [
  'closeToTray',
  'startMinimized',
  'launchAtStartup',
  'defaultGeneratorMode',
  'defaultPassphraseWords',
  'defaultPassphraseSeparator',
  'defaultPassphraseCapitalize',
  'defaultPassphraseIncludeNumber',
] as const;

export type SchemaV6SettingsKey = (typeof SCHEMA_V6_SETTINGS_KEYS)[number];

/** Clamp a prospective passphrase word-count value into the supported range (3–10). */
export function clampPassphraseWords(value: number): number {
  if (!Number.isFinite(value)) {
    return PASSPHRASE_DEFAULTS.DEFAULT_WORDS;
  }
  return Math.min(
    PASSPHRASE_DEFAULTS.MAX_WORDS,
    Math.max(PASSPHRASE_DEFAULTS.MIN_WORDS, Math.trunc(value)),
  );
}

/**
 * Validate a Schema v5/v6 hardening setting before it is persisted.
 * Returns `null` when valid, otherwise a safe validation error message.
 * `autoBackupMaxSnapshots` and `defaultPassphraseWords` are clamped into
 * their supported ranges by {@link normalizeVaultHardeningSetting}.
 */
export function validateVaultHardeningSetting(key: string, value: string): string | null {
  switch (key) {
    case 'autoBackupEnabled':
    case 'searchIncludeNotes':
    case 'searchIncludeCustomFields':
    case 'closeToTray':
    case 'startMinimized':
    case 'launchAtStartup':
    case 'defaultPassphraseCapitalize':
    case 'defaultPassphraseIncludeNumber':
    case 'trackItemUsage':
    case 'itemRevisionsEnabled':
      return value === 'true' || value === 'false' ? null : `Invalid boolean value for ${key}.`;
    case 'dormantAccountDays': {
      const parsedDays = Number.parseInt(value, 10);
      return Number.isFinite(parsedDays) && parsedDays > 0
        ? null
        : 'Invalid dormant account threshold.';
    }
    case 'autoBackupFrequency':
      return (AUTO_BACKUP_DEFAULTS.VALID_FREQUENCIES as readonly string[]).includes(value)
        ? null
        : `Invalid auto-backup frequency: ${value}.`;
    case 'defaultGeneratorMode':
      return value === 'password' || value === 'passphrase'
        ? null
        : `Invalid generator mode: ${value}.`;
    case 'defaultPassphraseSeparator':
      return (PASSPHRASE_DEFAULTS.VALID_SEPARATORS as readonly string[]).includes(value)
        ? null
        : 'Invalid passphrase separator.';
    case 'autoBackupMaxSnapshots':
    case 'defaultPassphraseWords':
    case 'autoBackupDir':
      return null;
    default:
      return null;
  }
}

/** Clamp a prospective snapshot-retention value into the supported range. */
export function clampAutoBackupMaxSnapshots(value: number): number {
  if (!Number.isFinite(value)) {
    return AUTO_BACKUP_DEFAULTS.MAX_SNAPSHOTS;
  }
  return Math.min(
    AUTO_BACKUP_DEFAULTS.MAX_SNAPSHOTS_LIMIT,
    Math.max(AUTO_BACKUP_DEFAULTS.MIN_SNAPSHOTS, Math.trunc(value)),
  );
}

/** Normalize a Schema v5/v6 hardening setting value before persistence. */
export function normalizeVaultHardeningSetting(key: string, value: string): string {
  if (key === 'autoBackupMaxSnapshots') {
    return String(clampAutoBackupMaxSnapshots(Number.parseInt(value, 10)));
  }
  if (key === 'defaultPassphraseWords') {
    return String(clampPassphraseWords(Number.parseInt(value, 10)));
  }
  if (key === 'dormantAccountDays') {
    const parsed = Number.parseInt(value, 10);
    return String(
      Math.min(
        USAGE_TRACKING_CONFIG.MAX_DORMANT_DAYS,
        Math.max(USAGE_TRACKING_CONFIG.MIN_DORMANT_DAYS, Number.isFinite(parsed) ? parsed : 365),
      ),
    );
  }
  return value;
}

/**
 * Read the configured clipboard auto-clear duration from the settings table.
 *
 * Falls back to the default (45s) when the vault database is not open or
 * the setting is absent/invalid, so existing main-process callers keep the
 * previous behavior until the user customizes the setting.
 */
export function getConfiguredClipboardAutoClearSeconds(): number | null {
  if (!isDatabaseOpen()) {
    return CLIPBOARD_DEFAULTS.AUTO_CLEAR_SECONDS;
  }

  try {
    const db = getDatabase();
    if (!db) {
      return CLIPBOARD_DEFAULTS.AUTO_CLEAR_SECONDS;
    }

    const stmt = db.prepare('SELECT value FROM settings WHERE key = ?');
    try {
      stmt.bind(['clipboardAutoClearSeconds']);
      if (!stmt.step()) {
        return CLIPBOARD_DEFAULTS.AUTO_CLEAR_SECONDS;
      }
      const row = stmt.getAsObject() as { value: string };
      return parseClipboardAutoClearSecondsSetting(row.value);
    } finally {
      stmt.free();
    }
  } catch {
    return CLIPBOARD_DEFAULTS.AUTO_CLEAR_SECONDS;
  }
}

export function registerSettingsHandlers(): void {
  registerAppLifecycleHandlers();

  ipcMain.handle(IPC_CHANNELS.SETTINGS_GET, (_event, { key }: { key: string }) => {
    try {
      if (!isDatabaseOpen()) {
        return { success: false, error: 'Database is not open.' };
      }

      const db = getDatabase();
      if (!db) {
        return { success: false, error: 'Database not available.' };
      }

      const stmt = db.prepare('SELECT value FROM settings WHERE key = ?');
      stmt.bind([key]);

      let value: string | null = null;
      if (stmt.step()) {
        const row = stmt.getAsObject() as { value: string };
        value = row.value;
      }
      stmt.free();

      return { success: true, data: value };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.SETTINGS_SET,
    (_event, { key, value }: { key: string; value: string }) => {
      try {
        if (!isDatabaseOpen()) {
          return { success: false, error: 'Database is not open.' };
        }

        const db = getDatabase();
        if (!db) {
          return { success: false, error: 'Database not available.' };
        }

        const normalizedKey = key;
        const validationError = validateVaultHardeningSetting(normalizedKey, value);
        if (validationError) {
          return { success: false, error: validationError };
        }
        const normalizedValue = normalizeVaultHardeningSetting(normalizedKey, value);

        db.run(
          'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
          [normalizedKey, normalizedValue],
        );

        if (normalizedKey === 'autoLockTime' || normalizedKey === 'auto_lock_time') {
          const parsed = Number.parseInt(normalizedValue, 10);
          updateAutoLockDuration(
            Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_AUTO_LOCK_TIME,
          );
        }

        return { success: true };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error',
        };
      }
    },
  );

  ipcMain.handle(IPC_CHANNELS.SETTINGS_GET_ALL, () => {
    try {
      if (!isDatabaseOpen()) {
        return { success: false, error: 'Database is not open.' };
      }

      const db = getDatabase();
      if (!db) {
        return { success: false, error: 'Database not available.' };
      }

      const stmt = db.prepare('SELECT key, value FROM settings ORDER BY key ASC');
      const settings: Record<string, string> = {};

      while (stmt.step()) {
        const row = stmt.getAsObject() as { key: string; value: string };
        settings[row.key] = row.value;
      }

      stmt.free();

      return { success: true, data: settings };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  });
}

/**
 * Best-effort mirror of lifecycle preferences into the vault settings
 * table (Schema v6 keys) so `settingsStore` stays in sync with the
 * app-level `{userData}/app-preferences.json` source of truth.
 * Silently skipped while the database is closed.
 */
function persistLifecyclePreferencesToDb(prefs: AppLifecyclePreferences): void {
  if (!isDatabaseOpen()) {
    return;
  }
  try {
    const db = getDatabase();
    if (!db) {
      return;
    }
    const entries: Array<[string, boolean]> = [
      ['closeToTray', prefs.closeToTray],
      ['startMinimized', prefs.startMinimized],
      ['launchAtStartup', prefs.launchAtStartup],
    ];
    for (const [key, value] of entries) {
      db.run(
        'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        [key, String(value)],
      );
    }
  } catch {
    // The preferences file remains authoritative.
  }
}

/**
 * IPC handlers for app-level background lifecycle preferences.
 * GET merges the actual OS login-item state; SET persists the file,
 * syncs the OS login item, and mirrors to the vault settings table.
 */
export function registerAppLifecycleHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.APP_GET_LIFECYCLE_PREFS, () => {
    try {
      return { success: true, data: readEffectiveLifecyclePreferences() };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.APP_SET_LIFECYCLE_PREFS,
    (_event, { prefs }: { prefs?: Partial<AppLifecyclePreferences> }) => {
      try {
        const current = readLifecyclePreferences();
        const next = parseLifecyclePreferences({
          ...current,
          ...sanitizeLifecyclePreferencePatch(prefs ?? {}),
        });

        writeLifecyclePreferences(next);
        applyContentProtectionToAllWindows(next.contentProtection);
        syncLoginItemSettings(next);
        persistLifecyclePreferencesToDb(next);

        return { success: true, data: next };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error',
        };
      }
    },
  );
}
