import React, { useState, useCallback, useMemo, useEffect } from 'react';
import Modal from '../ui/Modal';
import { useTranslation } from '../../i18n/useTranslation';
import { useSecureClipboard } from '../../hooks/useSecureClipboard';
import { useSettingsStore } from '../../stores/settingsStore';
import {
  generatePassword,
  generatePassphrase,
  evaluateStrength,
  type PasswordOptions,
} from '../../../shared/passwordGenerator';
import { PASSPHRASE_DEFAULTS } from '../../../shared/constants';
import type { GeneratorMode, PassphraseSeparator } from '../../../shared/types';

interface PasswordGeneratorProps {
  onUsePassword: (password: string) => void;
  onClose: () => void;
}

const STRENGTH_LABEL_KEYS = [
  'strength.veryWeak',
  'strength.weak',
  'strength.fair',
  'strength.strong',
  'strength.veryStrong',
] as const;

const SEPARATOR_OPTIONS: Array<{ value: PassphraseSeparator; label: string }> = [
  { value: '-', label: '-' },
  { value: ' ', label: 'Space' },
  { value: '.', label: '.' },
  { value: '_', label: '_' },
  { value: '', label: '(none)' },
];

const STRENGTH_COLORS = [
  'bg-danger-500',
  'bg-warning-500',
  'bg-warning-400',
  'bg-success-400',
  'bg-success-500',
];

export default function PasswordGenerator({
  onUsePassword,
  onClose,
}: PasswordGeneratorProps): React.ReactElement {
  const { t } = useTranslation();
  const { copySecure } = useSecureClipboard();
  const settings = useSettingsStore((state) => state.settings);
  const [mode, setMode] = useState<GeneratorMode>(settings?.defaultGeneratorMode ?? 'password');
  const [wordCount, setWordCount] = useState(
    settings?.defaultPassphraseWords ?? PASSPHRASE_DEFAULTS.DEFAULT_WORDS,
  );
  const [separator, setSeparator] = useState<PassphraseSeparator>(
    settings?.defaultPassphraseSeparator ?? PASSPHRASE_DEFAULTS.DEFAULT_SEPARATOR,
  );
  const [capitalize, setCapitalize] = useState(
    settings?.defaultPassphraseCapitalize ?? PASSPHRASE_DEFAULTS.DEFAULT_CAPITALIZE,
  );
  const [includeNumber, setIncludeNumber] = useState(
    settings?.defaultPassphraseIncludeNumber ?? PASSPHRASE_DEFAULTS.DEFAULT_INCLUDE_NUMBER,
  );
  const [passphraseMeta, setPassphraseMeta] = useState<{ score: number; entropy: number } | null>(
    null,
  );
  const [length, setLength] = useState(20);
  const [uppercase, setUppercase] = useState(true);
  const [lowercase, setLowercase] = useState(true);
  const [numbers, setNumbers] = useState(true);
  const [symbols, setSymbols] = useState(true);
  const [excludeAmbiguous, setExcludeAmbiguous] = useState(true);
  const [currentPassword, setCurrentPassword] = useState('');
  const [copyFeedback, setCopyFeedback] = useState('');
  const [history, setHistory] = useState<string[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);

  const options: PasswordOptions = useMemo(
    () => ({ length, uppercase, lowercase, numbers, symbols, excludeAmbiguous }),
    [length, uppercase, lowercase, numbers, symbols, excludeAmbiguous],
  );

  const regenerate = useCallback(() => {
    let pw: string;
    if (mode === 'passphrase') {
      const result = generatePassphrase({ wordCount, separator, capitalize, includeNumber });
      pw = result.value;
      setPassphraseMeta({ score: result.score, entropy: result.entropyBits });
    } else {
      pw = generatePassword(options);
      setPassphraseMeta(null);
    }
    setCurrentPassword(pw);
    setHistory((prev) => [pw, ...prev].slice(0, 10));
  }, [mode, options, wordCount, separator, capitalize, includeNumber]);

  useEffect(() => {
    regenerate();
  }, [regenerate]);

  // SECURITY: Clear generated passwords from React state on unmount to minimize
  // the window where plaintext passwords are held in memory. The history array
  // stores up to 10 previously generated passwords that must not persist after
  // the generator modal is closed.
  useEffect(() => {
    return () => {
      setCurrentPassword('');
      setHistory([]);
    };
  }, []);

  const handleCopy = useCallback(async () => {
    if (!currentPassword) return;
    // SECURITY: copy via the secure clipboard service (auto-clear enforced).
    const copied = await copySecure(currentPassword, 'password');
    if (!copied) return;
    setCopyFeedback(t('generator.copied'));
    setTimeout(() => setCopyFeedback(''), 2000);
  }, [currentPassword, copySecure, t]);

  const handleUse = useCallback(() => {
    onUsePassword(currentPassword);
    onClose();
  }, [currentPassword, onUsePassword, onClose]);

  const strength = useMemo(() => {
    if (!currentPassword) return { score: 0, label: '', entropy: 0 };
    if (mode === 'passphrase' && passphraseMeta) {
      return {
        score: passphraseMeta.score,
        label: STRENGTH_LABEL_KEYS[passphraseMeta.score],
        entropy: passphraseMeta.entropy,
      };
    }
    const evaluated = evaluateStrength(currentPassword);
    return {
      score: evaluated.score,
      label: STRENGTH_LABEL_KEYS[evaluated.score],
      entropy: evaluated.entropy,
    };
  }, [currentPassword, mode, passphraseMeta]);

  return (
    <Modal
      isOpen
      onClose={onClose}
      position="top"
      className="max-w-md"
      ariaLabel="Password Generator"
    >
      <div>
        <div className="flex items-center justify-between border-b border-surface-200 px-5 py-4 dark:border-surface-700">
          <h2 className="text-sm font-semibold text-surface-900 dark:text-surface-50">
            {t('generator.heading')}
          </h2>
          <button className="notion-button-ghost h-7 w-7 p-0" onClick={onClose} aria-label="Close">
            <svg
              xmlns="http://www.w3.org/2000/svg"
              className="h-4 w-4"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {/* Mode tabs: Password | Passphrase */}
        <div className="px-5 pt-4">
          <div className="flex rounded-lg bg-surface-100 p-1 dark:bg-surface-800">
            {(['password', 'passphrase'] as GeneratorMode[]).map((tabMode) => (
              <button
                key={tabMode}
                type="button"
                aria-pressed={mode === tabMode}
                onClick={() => setMode(tabMode)}
                className={`flex-1 rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
                  mode === tabMode
                    ? 'bg-white text-surface-900 shadow-sm dark:bg-surface-700 dark:text-surface-50'
                    : 'text-surface-500 hover:text-surface-700 dark:hover:text-surface-300'
                }`}
              >
                {t(
                  tabMode === 'password' ? 'generator.mode.password' : 'generator.mode.passphrase',
                )}
              </button>
            ))}
          </div>
        </div>

        <div className="space-y-5 px-5 py-4">
          {/* Generated password */}
          <div className="rounded-lg border border-surface-200 bg-surface-50 p-3 dark:border-surface-700 dark:bg-surface-800">
            <div className="flex items-center gap-2">
              <span className="flex-1 select-all break-all font-mono text-sm text-surface-900 dark:text-surface-50">
                {currentPassword}
              </span>
              <button
                className="notion-button-ghost h-8 w-8 shrink-0 p-0"
                onClick={regenerate}
                aria-label="Regenerate"
              >
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  className="h-4 w-4"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={2}
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"
                  />
                </svg>
              </button>
              <button
                className="notion-button-ghost h-8 w-8 shrink-0 p-0"
                onClick={handleCopy}
                aria-label="Copy"
              >
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  className="h-4 w-4"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={2}
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"
                  />
                </svg>
              </button>
            </div>
            {copyFeedback && <p className="mt-1 text-xs text-success-500">{copyFeedback}</p>}
          </div>

          {/* Strength + Entropy */}
          {currentPassword && (
            <div className="space-y-1.5">
              <div className="notion-progress-bar">
                <div
                  className={`notion-progress-fill ${STRENGTH_COLORS[strength.score]}`}
                  style={{ width: `${((strength.score + 1) / 5) * 100}%` }}
                />
              </div>
              <div className="flex justify-between text-xs">
                <span
                  className={`font-medium ${
                    strength.score < 2
                      ? 'text-danger-500'
                      : strength.score < 3
                        ? 'text-warning-500'
                        : 'text-success-500'
                  }`}
                >
                  {t(strength.label)}
                </span>
                <span className="text-surface-400">
                  {t('generator.entropyBits', { entropy: strength.entropy })}
                </span>
              </div>
            </div>
          )}

          {mode === 'password' && (
            <>
              {/* Length slider */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <label className="text-sm font-medium text-surface-700 dark:text-surface-300">
                    {t('generator.length')}
                  </label>
                  <span className="text-sm text-surface-500 dark:text-surface-400">{length}</span>
                </div>
                <input
                  type="range"
                  min={4}
                  max={128}
                  value={length}
                  onChange={(e) => setLength(Number(e.target.value))}
                  className="h-2 w-full cursor-pointer appearance-none rounded-full bg-surface-200 accent-accent-500 dark:bg-surface-700"
                />
                <div className="flex justify-between text-xs text-surface-400">
                  <span>4</span>
                  <span>128</span>
                </div>
              </div>

              {/* Toggles */}
              <div className="space-y-2.5">
                {(
                  [
                    {
                      key: 'uppercase',
                      label: t('settings.passwordDefaults.uppercase'),
                      value: uppercase,
                      setter: setUppercase,
                    },
                    {
                      key: 'lowercase',
                      label: t('settings.passwordDefaults.lowercase'),
                      value: lowercase,
                      setter: setLowercase,
                    },
                    {
                      key: 'numbers',
                      label: t('settings.passwordDefaults.numbers'),
                      value: numbers,
                      setter: setNumbers,
                    },
                    {
                      key: 'symbols',
                      label: t('settings.passwordDefaults.symbols'),
                      value: symbols,
                      setter: setSymbols,
                    },
                    {
                      key: 'excludeAmbiguous',
                      label: t('settings.passwordDefaults.excludeAmbiguous'),
                      value: excludeAmbiguous,
                      setter: setExcludeAmbiguous,
                    },
                  ] as const
                ).map(({ key, label, value, setter }) => (
                  <label key={key} className="flex cursor-pointer items-center gap-3">
                    <div
                      className={`flex h-5 w-5 items-center justify-center rounded border-2 transition-colors ${
                        value
                          ? 'border-accent-500 bg-accent-500'
                          : 'border-surface-300 dark:border-surface-600'
                      }`}
                      onClick={() => setter(!value)}
                    >
                      {value && (
                        <svg
                          xmlns="http://www.w3.org/2000/svg"
                          className="h-3.5 w-3.5 text-white"
                          fill="none"
                          viewBox="0 0 24 24"
                          stroke="currentColor"
                          strokeWidth={3}
                        >
                          <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                        </svg>
                      )}
                    </div>
                    <span className="select-none text-sm text-surface-700 dark:text-surface-300">
                      {label}
                    </span>
                  </label>
                ))}
              </div>
            </>
          )}

          {/* Passphrase controls */}
          {mode === 'passphrase' && (
            <div className="space-y-4">
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <label className="text-sm font-medium text-surface-700 dark:text-surface-300">
                    {t('generator.passphrase.words')}
                  </label>
                  <span className="text-sm text-surface-500 dark:text-surface-400">
                    {wordCount}
                  </span>
                </div>
                <input
                  type="range"
                  min={PASSPHRASE_DEFAULTS.MIN_WORDS}
                  max={PASSPHRASE_DEFAULTS.MAX_WORDS}
                  value={wordCount}
                  onChange={(e) => setWordCount(Number(e.target.value))}
                  className="h-2 w-full cursor-pointer appearance-none rounded-full bg-surface-200 accent-accent-500 dark:bg-surface-700"
                />
                <div className="flex justify-between text-xs text-surface-400">
                  <span>{PASSPHRASE_DEFAULTS.MIN_WORDS}</span>
                  <span>{PASSPHRASE_DEFAULTS.MAX_WORDS}</span>
                </div>
              </div>
              <div className="space-y-2">
                <label className="text-sm font-medium text-surface-700 dark:text-surface-300">
                  {t('generator.passphrase.separator')}
                </label>
                <select
                  className="notion-input h-9"
                  value={separator}
                  onChange={(e) => setSeparator(e.target.value as PassphraseSeparator)}
                  aria-label={t('generator.passphrase.separator')}
                >
                  {SEPARATOR_OPTIONS.map((option) => (
                    <option key={option.label} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-2.5">
                {(
                  [
                    {
                      label: t('generator.passphrase.capitalize'),
                      value: capitalize,
                      setter: setCapitalize,
                    },
                    {
                      label: t('generator.passphrase.includeNumber'),
                      value: includeNumber,
                      setter: setIncludeNumber,
                    },
                  ] as const
                ).map(({ label, value, setter }) => (
                  <label key={label} className="flex cursor-pointer items-center gap-3">
                    <div
                      className={`flex h-5 w-5 items-center justify-center rounded border-2 transition-colors ${
                        value
                          ? 'border-accent-500 bg-accent-500'
                          : 'border-surface-300 dark:border-surface-600'
                      }`}
                      onClick={() => setter(!value)}
                    >
                      {value && (
                        <svg
                          xmlns="http://www.w3.org/2000/svg"
                          className="h-3.5 w-3.5 text-white"
                          fill="none"
                          viewBox="0 0 24 24"
                          stroke="currentColor"
                          strokeWidth={3}
                        >
                          <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                        </svg>
                      )}
                    </div>
                    <span className="select-none text-sm text-surface-700 dark:text-surface-300">
                      {label}
                    </span>
                  </label>
                ))}
              </div>
            </div>
          )}

          {/* History */}
          {history.length > 1 && (
            <div className="space-y-1.5">
              <button
                className="flex items-center gap-1 text-xs text-surface-500 transition-colors hover:text-surface-700 dark:hover:text-surface-300"
                onClick={() => setHistoryOpen(!historyOpen)}
              >
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  className={`h-3.5 w-3.5 transition-transform ${historyOpen ? 'rotate-90' : ''}`}
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={2}
                >
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
                </svg>
                {t('generator.history', { count: history.length })}
              </button>
              {historyOpen && (
                <div className="max-h-[120px] space-y-1 overflow-y-auto">
                  {history.map((pw, i) => (
                    <div
                      key={`${pw}-${i}`}
                      className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 transition-colors hover:bg-surface-100 dark:hover:bg-surface-800"
                      onClick={() => {
                        setCurrentPassword(pw);
                        setHistoryOpen(false);
                      }}
                    >
                      <span className="flex-1 truncate font-mono text-xs text-surface-600 dark:text-surface-400">
                        {pw}
                      </span>
                      {i === 0 && (
                        <span className="text-[10px] font-medium text-accent-500">
                          {t('generator.current')}
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-surface-200 bg-surface-50 px-5 py-3 dark:border-surface-700 dark:bg-surface-800/50">
          <button className="notion-button-ghost h-8 text-xs" onClick={onClose}>
            {t('generator.cancel')}
          </button>
          <button className="notion-button-primary h-8 gap-1.5 text-xs" onClick={handleUse}>
            <svg
              xmlns="http://www.w3.org/2000/svg"
              className="h-3.5 w-3.5"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
            </svg>
            {t('generator.usePassword')}
          </button>
        </div>
      </div>
    </Modal>
  );
}
