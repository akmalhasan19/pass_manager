import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  closeDatabase,
  getDatabase,
  initializeSqlJs,
  openDatabaseForVault,
} from '../../../src/main/database/connection';
import { runSchema } from '../../../src/main/database/migrations';
import { createVaultMetadata } from '../../../src/main/file-system/storageManager';
import { invalidateRegistryCache } from '../../../src/main/file-system/vaultRegistry';
import {
  DEFAULT_SHORTCUTS,
  getShortcutBindings,
  resetShortcutBindings,
  setShortcutBindings,
  updateShortcutBinding,
  type ShortcutMap,
} from '../../../src/main/shortcuts/shortcutManager';
import {
  findShortcutConflict,
  loadPersistedShortcutBindings,
  persistShortcutBindingsToSettings,
  deletePersistedShortcutBindings,
} from '../../../src/main/ipc/shortcutHandlers';
import {
  getConfiguredClipboardAutoClearSeconds,
  parseClipboardAutoClearSecondsSetting,
} from '../../../src/main/ipc/settingsHandlers';

const testDataDir = join(process.cwd(), 'test-data', 'shortcut-persistence');

vi.mock('electron', () => ({
  app: {
    getAppPath: () => process.cwd(),
    getPath: (name: string) => {
      if (name !== 'userData') {
        throw new Error(`Unexpected Electron path request: ${name}`);
      }
      return testDataDir;
    },
  },
  ipcMain: {
    handle: vi.fn(),
    removeHandler: vi.fn(),
  },
  BrowserWindow: class MockBrowserWindow {
    static getAllWindows = vi.fn(() => []);
    static getFocusedWindow = vi.fn(() => null);
    isDestroyed = vi.fn(() => true);
    webContents = { send: vi.fn() };
  },
  globalShortcut: {
    register: vi.fn(() => true),
    unregisterAll: vi.fn(),
    isRegistered: vi.fn(() => false),
  },
  clipboard: {
    write: vi.fn(),
    readText: vi.fn(() => ''),
    clear: vi.fn(),
  },
  Notification: class MockNotification {
    static isSupported = vi.fn(() => false);
    show = vi.fn();
  },
}));

function resetTestData(): void {
  try {
    closeDatabase();
  } catch {
    // Ignore close errors during cleanup
  }
  invalidateRegistryCache();
  rmSync(testDataDir, { recursive: true, force: true });
  mkdirSync(testDataDir, { recursive: true });
}

function openVaultWithSchema(): void {
  const vault = createVaultMetadata({ name: 'Shortcut Persistence' });
  openDatabaseForVault(vault.id);
  runSchema(getDatabase());
}

function readSettingsRow(key: string): string | null {
  const db = getDatabase();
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
}

describe('shortcut binding conflicts', () => {
  it('detects an accelerator already assigned to another action', () => {
    const bindings = getShortcutBindings();
    expect(findShortcutConflict(bindings, 'COPY_USERNAME', bindings.COPY_PASSWORD)).toBe(
      'COPY_PASSWORD',
    );
  });

  it('does not flag rebinding an action to its own accelerator', () => {
    const bindings = getShortcutBindings();
    expect(findShortcutConflict(bindings, 'COPY_PASSWORD', bindings.COPY_PASSWORD)).toBeNull();
  });

  it('returns null for a free accelerator', () => {
    const bindings = getShortcutBindings();
    expect(findShortcutConflict(bindings, 'LOCK_VAULT', 'Ctrl+Alt+9')).toBeNull();
  });
});

describe('shortcutManager binding setters', () => {
  beforeEach(() => {
    resetShortcutBindings();
  });

  it('applies valid bindings and skips invalid, conflicting, or unknown entries', () => {
    const before = getShortcutBindings();

    setShortcutBindings({ COPY_PASSWORD: 'Ctrl+Alt+P' });
    expect(getShortcutBindings().COPY_PASSWORD).toBe('Ctrl+Alt+P');

    // Invalid: no modifier
    setShortcutBindings({ COPY_USERNAME: 'NoModifier' });
    expect(getShortcutBindings().COPY_USERNAME).toBe(before.COPY_USERNAME);

    // Conflict: same accelerator as COPY_PASSWORD's new binding
    setShortcutBindings({ LOCK_VAULT: 'Ctrl+Alt+P' });
    expect(getShortcutBindings().LOCK_VAULT).toBe(before.LOCK_VAULT);

    // Unknown action key is ignored
    setShortcutBindings({ NOT_AN_ACTION: 'Ctrl+Alt+Z' } as unknown as Partial<ShortcutMap>);
    expect(getShortcutBindings()).not.toHaveProperty('NOT_AN_ACTION');
  });

  it('resetShortcutBindings restores the platform defaults', () => {
    updateShortcutBinding('COPY_PASSWORD', 'Ctrl+Alt+P');
    expect(getShortcutBindings().COPY_PASSWORD).toBe('Ctrl+Alt+P');

    const reset = resetShortcutBindings();
    expect(reset).toEqual({ ...DEFAULT_SHORTCUTS });
    expect(getShortcutBindings()).toEqual({ ...DEFAULT_SHORTCUTS });
  });
});

describe('persisted shortcut bindings (settings table)', () => {
  beforeAll(async () => {
    await initializeSqlJs();
  });

  beforeEach(() => {
    resetTestData();
    resetShortcutBindings();
  });

  afterEach(() => {
    resetTestData();
    resetShortcutBindings();
  });

  it('persists bindings, reloads them after reset, and deletes the override', () => {
    openVaultWithSchema();

    updateShortcutBinding('QUICK_PICKER', 'Ctrl+Alt+Space');
    persistShortcutBindingsToSettings();

    const raw = readSettingsRow('globalShortcuts');
    expect(raw).not.toBeNull();
    expect(JSON.parse(raw as string)).toMatchObject({ QUICK_PICKER: 'Ctrl+Alt+Space' });

    resetShortcutBindings();
    expect(getShortcutBindings().QUICK_PICKER).toBe(DEFAULT_SHORTCUTS.QUICK_PICKER);

    loadPersistedShortcutBindings();
    expect(getShortcutBindings().QUICK_PICKER).toBe('Ctrl+Alt+Space');

    deletePersistedShortcutBindings();
    expect(readSettingsRow('globalShortcuts')).toBeNull();
  });

  it('ignores corrupted persisted JSON without throwing', () => {
    openVaultWithSchema();
    getDatabase().run(
      "INSERT INTO settings (key, value) VALUES ('globalShortcuts', 'not-json{') ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    );

    expect(() => loadPersistedShortcutBindings()).not.toThrow();
    expect(getShortcutBindings()).toEqual({ ...DEFAULT_SHORTCUTS });
  });
});

describe('clipboard auto-clear setting parsing', () => {
  it('parses stored values: seconds, never (0), and fallbacks', () => {
    expect(parseClipboardAutoClearSecondsSetting('45')).toBe(45);
    expect(parseClipboardAutoClearSecondsSetting('120')).toBe(120);
    expect(parseClipboardAutoClearSecondsSetting('0')).toBeNull();
    expect(parseClipboardAutoClearSecondsSetting('')).toBe(45);
    expect(parseClipboardAutoClearSecondsSetting(null)).toBe(45);
    expect(parseClipboardAutoClearSecondsSetting(undefined)).toBe(45);
    expect(parseClipboardAutoClearSecondsSetting('junk')).toBe(45);
    expect(parseClipboardAutoClearSecondsSetting('-5')).toBe(45);
  });
});

describe('getConfiguredClipboardAutoClearSeconds', () => {
  beforeAll(async () => {
    await initializeSqlJs();
  });

  beforeEach(() => {
    resetTestData();
  });

  afterEach(() => {
    resetTestData();
  });

  it('falls back to 45s when no database is open', () => {
    expect(getConfiguredClipboardAutoClearSeconds()).toBe(45);
  });

  it('reads the configured value from the settings table', () => {
    openVaultWithSchema();

    // Missing row (fresh schema seeds 45 via INSERT OR IGNORE, delete to test fallback)
    getDatabase().run("DELETE FROM settings WHERE key = 'clipboardAutoClearSeconds'");
    expect(getConfiguredClipboardAutoClearSeconds()).toBe(45);

    getDatabase().run(
      "INSERT INTO settings (key, value) VALUES ('clipboardAutoClearSeconds', '30')",
    );
    expect(getConfiguredClipboardAutoClearSeconds()).toBe(30);

    getDatabase().run("UPDATE settings SET value = '0' WHERE key = 'clipboardAutoClearSeconds'");
    expect(getConfiguredClipboardAutoClearSeconds()).toBeNull();

    getDatabase().run("UPDATE settings SET value = 'junk' WHERE key = 'clipboardAutoClearSeconds'");
    expect(getConfiguredClipboardAutoClearSeconds()).toBe(45);
  });
});
