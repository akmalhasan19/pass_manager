import { PASSPHRASE_DEFAULTS } from './constants';
import type { GeneratorResult, PassphraseOptions, PassphraseSeparator } from './types';
import { EFF_SHORT_WORDLIST } from './wordlists/effShortWordlist';

/**
 * Unified password & passphrase generator (Fase 4).
 *
 * Pure module with zero Node/Electron dependencies: `globalThis.crypto`
 * behaves identically in the main process and the renderer/browser
 * extension popup, so one implementation serves every surface.
 *
 * All randomness goes through {@link randomIntUnbiased} (rejection
 * sampling) — no modulo bias, and generated passwords guarantee at
 * least one character from every active character class whenever the
 * requested length allows it.
 */

export { EFF_SHORT_WORDLIST };
export const EFF_WORDLIST: readonly string[] = EFF_SHORT_WORDLIST;

// ---------------------------------------------------------------------------
// Unbiased randomness
// ---------------------------------------------------------------------------

/**
 * Uniform integer in `[0, maxExclusive)` via rejection sampling over
 * 32-bit random values. Returns 0 for `maxExclusive <= 1`.
 */
export function randomIntUnbiased(maxExclusive: number): number {
  if (maxExclusive <= 1) return 0;
  const range = 0x1_0000_0000; // 2^32
  const limit = range - (range % maxExclusive);
  const buf = new Uint32Array(1);
  let value: number;
  do {
    globalThis.crypto.getRandomValues(buf);
    value = buf[0];
  } while (value >= limit);
  return value % maxExclusive;
}

function shuffleInPlace<T>(values: T[]): T[] {
  for (let i = values.length - 1; i > 0; i--) {
    const j = randomIntUnbiased(i + 1);
    const tmp = values[i];
    values[i] = values[j];
    values[j] = tmp;
  }
  return values;
}

// ---------------------------------------------------------------------------
// Password generation
// ---------------------------------------------------------------------------

export interface PasswordOptions {
  length: number;
  uppercase: boolean;
  lowercase: boolean;
  numbers: boolean;
  symbols: boolean;
  excludeAmbiguous: boolean;
}

export const DEFAULT_PASSWORD_OPTIONS: PasswordOptions = {
  length: 20,
  uppercase: true,
  lowercase: true,
  numbers: true,
  symbols: true,
  excludeAmbiguous: true,
};

const UPPERCASE = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWERCASE = 'abcdefghijkmnopqrstuvwxyz';
const NUMBERS = '23456789';
const SYMBOLS = '!@#$%^&*()_+-=[]{}|;:,.<>?~';
const AMBIGUOUS = '0O1lI';

function filterAmbiguous(pool: string): string {
  let filtered = pool;
  for (const char of AMBIGUOUS) {
    filtered = filtered.replace(char, '');
  }
  return filtered;
}

/** Active character pools after the ambiguous-character filter. */
function getActivePools(options: PasswordOptions): string[] {
  const pools: string[] = [];
  if (options.uppercase) pools.push(UPPERCASE);
  if (options.lowercase) pools.push(LOWERCASE);
  if (options.numbers) pools.push(NUMBERS);
  if (options.symbols) pools.push(SYMBOLS);

  const active = options.excludeAmbiguous ? pools.map(filterAmbiguous) : pools;
  const nonEmpty = active.filter((pool) => pool.length > 0);

  // Historical fallback: lowercase + numbers when nothing is selected.
  if (nonEmpty.length === 0) {
    return [
      options.excludeAmbiguous ? filterAmbiguous(LOWERCASE) : LOWERCASE,
      options.excludeAmbiguous ? filterAmbiguous(NUMBERS) : NUMBERS,
    ];
  }
  return nonEmpty;
}

export function generatePassword(options: Partial<PasswordOptions> = {}): string {
  const merged: PasswordOptions = { ...DEFAULT_PASSWORD_OPTIONS, ...options };
  const { length } = merged;
  if (!Number.isFinite(length) || length <= 0) {
    return '';
  }
  const targetLength = Math.trunc(length);

  const pools = getActivePools(merged);
  const combined = pools.join('');
  const chars: string[] = [];

  // Guarantee one character from every active class when the length
  // allows it, then fill the remainder from the combined pool.
  if (targetLength >= pools.length) {
    for (const pool of pools) {
      chars.push(pool[randomIntUnbiased(pool.length)]);
    }
  }
  while (chars.length < targetLength) {
    chars.push(combined[randomIntUnbiased(combined.length)]);
  }

  return shuffleInPlace(chars).join('');
}

// ---------------------------------------------------------------------------
// Strength evaluation (shared thresholds)
// ---------------------------------------------------------------------------

export function calculateEntropy(password: string): number {
  let poolSize = 0;

  if (/[a-z]/.test(password)) poolSize += 26;
  if (/[A-Z]/.test(password)) poolSize += 26;
  if (/[0-9]/.test(password)) poolSize += 10;
  if (/[^a-zA-Z0-9]/.test(password)) poolSize += 33;

  if (poolSize === 0) return 0;

  return Math.log2(poolSize) * password.length;
}

export type StrengthLabel = 'Very Weak' | 'Weak' | 'Fair' | 'Strong' | 'Very Strong';

export interface StrengthResult {
  score: 0 | 1 | 2 | 3 | 4;
  label: StrengthLabel;
  entropy: number;
}

const STRENGTH_LABELS: StrengthLabel[] = ['Very Weak', 'Weak', 'Fair', 'Strong', 'Very Strong'];

/** Score purely from entropy bits (used for passphrases). */
function scoreForEntropy(entropy: number): 0 | 1 | 2 | 3 | 4 {
  if (entropy < 28) return 0;
  if (entropy < 36) return 1;
  if (entropy < 60) return 2;
  if (entropy < 80) return 3;
  return 4;
}

export function evaluateStrength(password: string): StrengthResult {
  const entropy = calculateEntropy(password);
  const length = password.length;

  let score: 0 | 1 | 2 | 3 | 4;

  if (length < 6 || entropy < 28) {
    score = 0;
  } else if (length < 8 || entropy < 36) {
    score = 1;
  } else if (length < 12 || entropy < 60) {
    score = 2;
  } else if (length < 16 || entropy < 80) {
    score = 3;
  } else {
    score = 4;
  }

  return { score, label: STRENGTH_LABELS[score], entropy: Math.round(entropy) };
}

// ---------------------------------------------------------------------------
// Passphrase generation (EFF Short Wordlist / Diceware)
// ---------------------------------------------------------------------------

/** Normalize partial passphrase options against the shared defaults. */
export function normalizePassphraseOptions(
  options: Partial<PassphraseOptions> = {},
): PassphraseOptions {
  const rawWordCount = options.wordCount;
  const wordCount = Number.isFinite(rawWordCount)
    ? Math.min(
        PASSPHRASE_DEFAULTS.MAX_WORDS,
        Math.max(PASSPHRASE_DEFAULTS.MIN_WORDS, Math.trunc(rawWordCount as number)),
      )
    : PASSPHRASE_DEFAULTS.DEFAULT_WORDS;

  const separator: PassphraseSeparator =
    typeof options.separator === 'string' &&
    (PASSPHRASE_DEFAULTS.VALID_SEPARATORS as readonly string[]).includes(options.separator)
      ? options.separator
      : PASSPHRASE_DEFAULTS.DEFAULT_SEPARATOR;

  return {
    wordCount,
    separator,
    capitalize:
      typeof options.capitalize === 'boolean'
        ? options.capitalize
        : PASSPHRASE_DEFAULTS.DEFAULT_CAPITALIZE,
    includeNumber:
      typeof options.includeNumber === 'boolean'
        ? options.includeNumber
        : PASSPHRASE_DEFAULTS.DEFAULT_INCLUDE_NUMBER,
  };
}

/**
 * True passphrase entropy for normalized options:
 * `words * log2(|wordlist|) + (number ? log2(100) + log2(words) : 0)`.
 */
export function calculatePassphraseEntropy(options: PassphraseOptions): number {
  const normalized = normalizePassphraseOptions(options);
  let entropy = normalized.wordCount * Math.log2(EFF_SHORT_WORDLIST.length);
  if (normalized.includeNumber) {
    entropy += Math.log2(100) + Math.log2(normalized.wordCount);
  }
  return entropy;
}

export function generatePassphrase(options: Partial<PassphraseOptions> = {}): GeneratorResult {
  const normalized = normalizePassphraseOptions(options);

  const words: string[] = [];
  for (let i = 0; i < normalized.wordCount; i++) {
    const word = EFF_SHORT_WORDLIST[randomIntUnbiased(EFF_SHORT_WORDLIST.length)];
    words.push(normalized.capitalize ? word.charAt(0).toUpperCase() + word.slice(1) : word);
  }

  if (normalized.includeNumber) {
    const index = randomIntUnbiased(normalized.wordCount);
    words[index] = `${words[index]}${randomIntUnbiased(100)}`;
  }

  const entropyBits = Math.round(calculatePassphraseEntropy(normalized));
  const score = scoreForEntropy(entropyBits);

  return {
    value: words.join(normalized.separator),
    entropyBits,
    score,
    label: STRENGTH_LABELS[score],
  };
}
