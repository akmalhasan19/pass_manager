import { create } from 'zustand';
import type { AppSettings } from '../../shared/types';
import {
  AUTO_BACKUP_DEFAULTS,
  CLIPBOARD_DEFAULTS,
  PASSPHRASE_DEFAULTS,
  USAGE_TRACKING_CONFIG,
} from '../../shared/constants';

const DEFAULT_SETTINGS: AppSettings = {
  autoLockTime: 300000,
  theme: 'system',
  defaultPasswordLength: 20,
  defaultPasswordUppercase: true,
  defaultPasswordLowercase: true,
  defaultPasswordNumbers: true,
  defaultPasswordSymbols: true,
  defaultPasswordExcludeAmbiguous: true,
  trashAutoPurgeDays: 30,
  passwordHealthOldDays: 90,
  otpPrivacyMode: false,
  otpOnboardingShown: false,
  extensionIntegrationEnabled: true,
  extensionSetupDismissed: false,
  clipboardAutoClearSeconds: CLIPBOARD_DEFAULTS.AUTO_CLEAR_SECONDS,
  globalShortcuts: '',
  autoBackupEnabled: AUTO_BACKUP_DEFAULTS.ENABLED,
  autoBackupFrequency: AUTO_BACKUP_DEFAULTS.FREQUENCY,
  autoBackupMaxSnapshots: AUTO_BACKUP_DEFAULTS.MAX_SNAPSHOTS,
  autoBackupDir: '',
  searchIncludeNotes: true,
  searchIncludeCustomFields: true,
  closeToTray: true,
  startMinimized: false,
  launchAtStartup: false,
  defaultGeneratorMode: 'password',
  defaultPassphraseWords: PASSPHRASE_DEFAULTS.DEFAULT_WORDS,
  defaultPassphraseSeparator: PASSPHRASE_DEFAULTS.DEFAULT_SEPARATOR,
  defaultPassphraseCapitalize: PASSPHRASE_DEFAULTS.DEFAULT_CAPITALIZE,
  defaultPassphraseIncludeNumber: PASSPHRASE_DEFAULTS.DEFAULT_INCLUDE_NUMBER,
  trackItemUsage: USAGE_TRACKING_CONFIG.DEFAULT_ENABLED,
  dormantAccountDays: USAGE_TRACKING_CONFIG.DEFAULT_DORMANT_DAYS,
  itemRevisionsEnabled: true,
};

type SettingKey = keyof AppSettings;

interface SettingsState {
  settings: AppSettings;
  isLoaded: boolean;
  isLoading: boolean;
  error: string | null;
  loadSettings: () => Promise<void>;
  updateSetting: <K extends SettingKey>(key: K, value: AppSettings[K]) => Promise<void>;
  reset: () => void;
}

export const useSettingsStore = create<SettingsState>((set, get) => ({
  settings: { ...DEFAULT_SETTINGS },
  isLoaded: false,
  isLoading: false,
  error: null,

  loadSettings: async () => {
    if (get().isLoaded) return;
    set({ isLoading: true, error: null });
    try {
      const loaded = await window.electron.settings.getAll();
      const parsed: AppSettings = { ...DEFAULT_SETTINGS };
      const defaults = DEFAULT_SETTINGS as unknown as Record<string, unknown>;
      const target = parsed as unknown as Record<string, unknown>;
      for (const [key, value] of Object.entries(loaded)) {
        if (key in defaults) {
          const defaultVal = defaults[key];
          if (typeof defaultVal === 'boolean') {
            target[key] = value === 'true' || value === true;
          } else if (typeof defaultVal === 'number') {
            target[key] = Number(value);
          } else {
            target[key] = value;
          }
          if (key === 'autoBackupFrequency') {
            const frequency = String(target[key]);
            target[key] = (AUTO_BACKUP_DEFAULTS.VALID_FREQUENCIES as readonly string[]).includes(
              frequency,
            )
              ? frequency
              : AUTO_BACKUP_DEFAULTS.FREQUENCY;
          }
          if (key === 'autoBackupMaxSnapshots') {
            const parsed = Number(target[key]);
            target[key] = Number.isFinite(parsed)
              ? Math.min(
                  AUTO_BACKUP_DEFAULTS.MAX_SNAPSHOTS_LIMIT,
                  Math.max(AUTO_BACKUP_DEFAULTS.MIN_SNAPSHOTS, Math.trunc(parsed)),
                )
              : AUTO_BACKUP_DEFAULTS.MAX_SNAPSHOTS;
          }
          if (key === 'defaultGeneratorMode') {
            const mode = String(target[key]);
            target[key] = mode === 'password' || mode === 'passphrase' ? mode : 'password';
          }
          if (key === 'defaultPassphraseWords') {
            const parsed = Number(target[key]);
            target[key] = Number.isFinite(parsed)
              ? Math.min(
                  PASSPHRASE_DEFAULTS.MAX_WORDS,
                  Math.max(PASSPHRASE_DEFAULTS.MIN_WORDS, Math.trunc(parsed)),
                )
              : PASSPHRASE_DEFAULTS.DEFAULT_WORDS;
          }
          if (key === 'defaultPassphraseSeparator') {
            const separator = String(target[key]);
            target[key] = (PASSPHRASE_DEFAULTS.VALID_SEPARATORS as readonly string[]).includes(
              separator,
            )
              ? separator
              : PASSPHRASE_DEFAULTS.DEFAULT_SEPARATOR;
          }
          if (key === 'dormantAccountDays') {
            const days = Number(target[key]);
            target[key] = Number.isFinite(days)
              ? Math.min(
                  USAGE_TRACKING_CONFIG.MAX_DORMANT_DAYS,
                  Math.max(USAGE_TRACKING_CONFIG.MIN_DORMANT_DAYS, Math.trunc(days)),
                )
              : USAGE_TRACKING_CONFIG.DEFAULT_DORMANT_DAYS;
          }
        }
      }
      set({
        settings: parsed,
        isLoaded: true,
        isLoading: false,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to load settings';
      set({ isLoading: false, error: message });
    }
  },

  updateSetting: async (key, value) => {
    set({ error: null });
    try {
      await window.electron.settings.set(key, String(value));
      set((state) => ({
        settings: { ...state.settings, [key]: value },
      }));
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to update setting';
      set({ error: message });
    }
  },

  /**
   * Reset settings store to unloaded state.
   * Called during vault switch/lock so the next vault loads its own settings.
   */
  reset: () =>
    set({
      settings: { ...DEFAULT_SETTINGS },
      isLoaded: false,
      isLoading: false,
      error: null,
    }),
}));
