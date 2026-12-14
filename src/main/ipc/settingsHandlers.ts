import { ipcMain } from 'electron';
import { IPC_CHANNELS } from '../../shared/ipcChannels';
import { CLIPBOARD_DEFAULTS } from '../../shared/constants';
import { isDatabaseOpen, getDatabase } from '../database/connection';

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

        db.run(
          'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
          [key, value],
        );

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
