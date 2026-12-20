import type { WeakPasswordReasonCode } from '../../shared/types';
import { COMMON_PASSWORDS, COMMON_PASSWORD_SUBSTRINGS } from './commonPasswords';

export interface PasswordStrengthContext {
  username?: string;
  url?: string;
}

export interface PasswordStrengthResult {
  isWeak: boolean;
  reasonCode: WeakPasswordReasonCode | null;
  reason: string;
  effectiveBits: number;
}

/** Minimum coverage ratio of pattern characters before the password is flagged as critical. */
const CRITICAL_PATTERN_COVERAGE = 0.5;
/** Minimum effective entropy (bits) for a password to be considered strong. */
const MIN_EFFECTIVE_BITS = 48;
const MIN_PATTERN_LENGTH = 4;

// ---------------------------------------------------------------------------
// L33tspeak normalization
// ---------------------------------------------------------------------------

const LEET_MAP: Record<string, string> = {
  '@': 'a',
  '4': 'a',
  '0': 'o',
  '1': 'i',
  '!': 'i',
  '3': 'e',
  $: 's',
  '5': 's',
  '7': 't',
};

const LEET_MAP_ALT: Record<string, string> = {
  ...LEET_MAP,
  '1': 'l',
  '!': 'l',
};

function applyLeetMap(input: string, map: Record<string, string>): string {
  let out = '';
  for (const ch of input) {
    out += map[ch] ?? ch;
  }
  return out;
}

/**
 * Normalizes l33tspeak substitutions to lowercase letters so dictionary and
 * common-word checks also catch variants such as `P@ssw0rd123!`.
 */
export function normalizeLeetspeak(input: string): string {
  return applyLeetMap(input.toLowerCase(), LEET_MAP);
}

function normalizeLeetspeakAlt(input: string): string {
  return applyLeetMap(input.toLowerCase(), LEET_MAP_ALT);
}

// ---------------------------------------------------------------------------
// Keyboard-walk detection
// ---------------------------------------------------------------------------

const KEYBOARD_ROWS = ['1234567890', 'qwertyuiop', 'asdfghjkl', 'zxcvbnm'] as const;

const DIAGONAL_WALKS = [
  '1qaz',
  '2wsx',
  '3edc',
  '4rfv',
  '5tgb',
  '6yhn',
  '7ujm',
  '8ik',
  '9ol',
  '0p',
  'qaz',
  'wsx',
  'edc',
  'rfv',
  'tgb',
  'yhn',
  'ujm',
] as const;

function interleaveRows(a: string, b: string): string {
  const len = Math.max(a.length, b.length);
  let out = '';
  for (let i = 0; i < len; i++) {
    out += (a[i] ?? '') + (b[i] ?? '');
  }
  return out;
}

function buildKeyboardWalks(): string[] {
  const walks = new Set<string>();
  const add = (value: string) => {
    if (value.length < MIN_PATTERN_LENGTH) return;
    walks.add(value);
    walks.add([...value].reverse().join(''));
  };

  for (const row of KEYBOARD_ROWS) add(row);
  for (const diag of DIAGONAL_WALKS) add(diag);

  // Interleaved adjacent-row walks (e.g. "1q2w3e4r5t", "qazwsxedc" style).
  add(interleaveRows(KEYBOARD_ROWS[0], KEYBOARD_ROWS[1]));
  add(interleaveRows(KEYBOARD_ROWS[1], KEYBOARD_ROWS[2]));
  add(interleaveRows(KEYBOARD_ROWS[2], KEYBOARD_ROWS[3]));
  add(interleaveRows('qaz', 'wsx') + 'edcrfvtgbyhnujmikolp');
  add('1qaz2wsx3edc4rfv5tgb6yhn7ujm8ik9ol0p');

  return Array.from(walks);
}

const KEYBOARD_WALKS = buildKeyboardWalks();

/** All unique contiguous substrings (length >= 4) of every known keyboard walk. */
const KEYBOARD_WALK_SUBSTRINGS: readonly string[] = (() => {
  const set = new Set<string>();
  for (const walk of KEYBOARD_WALKS) {
    for (let i = 0; i < walk.length; i++) {
      for (let len = MIN_PATTERN_LENGTH; i + len <= walk.length; len++) {
        set.add(walk.slice(i, i + len));
      }
    }
  }
  return Array.from(set).sort((a, b) => b.length - a.length || a.localeCompare(b));
})();

interface PatternScanResult {
  matched: string | null;
  /** Boolean mask of indices covered by a matched pattern. */
  covered: boolean[];
}

function scanKeyboardWalk(input: string): PatternScanResult {
  const lower = input.toLowerCase();
  const covered = new Array<boolean>(lower.length).fill(false);
  let matched: string | null = null;
  for (const sub of KEYBOARD_WALK_SUBSTRINGS) {
    let from = 0;
    let idx = lower.indexOf(sub, from);
    while (idx !== -1) {
      if (!matched || sub.length > matched.length) matched = sub;
      for (let i = idx; i < idx + sub.length; i++) covered[i] = true;
      from = idx + 1;
      idx = lower.indexOf(sub, from);
    }
  }
  return { matched, covered };
}

/**
 * Detects a QWERTY keyboard walk (horizontal, diagonal, or interleaved rows)
 * of at least 4 characters, forward or backward.
 * Returns the longest matched sequence or `null`.
 */
export function detectKeyboardWalk(input: string): string | null {
  return scanKeyboardWalk(input).matched;
}

// ---------------------------------------------------------------------------
// Sequence & repetition detection
// ---------------------------------------------------------------------------

function charClass(ch: string): 'digit' | 'letter' | 'other' {
  if (ch >= '0' && ch <= '9') return 'digit';
  if (ch >= 'a' && ch <= 'z') return 'letter';
  return 'other';
}

function scanSequenceOrRepeat(input: string): PatternScanResult {
  const lower = input.toLowerCase();
  const covered = new Array<boolean>(lower.length).fill(false);
  let matched: string | null = null;

  const mark = (start: number, end: number) => {
    const len = end - start;
    if (len < MIN_PATTERN_LENGTH) return;
    const segment = lower.slice(start, end);
    if (!matched || len > matched.length) matched = segment;
    for (let i = start; i < end; i++) covered[i] = true;
  };

  // Repeated single character runs ("aaaa", "1111").
  let i = 0;
  while (i < lower.length) {
    let j = i + 1;
    while (j < lower.length && lower[j] === lower[i]) j++;
    if (j - i >= 3) mark(i, j);
    i = j;
  }

  // Repeated blocks ("abcabc", "abab", "12ab12ab").
  const repeatRegex = /([a-z0-9]{1,4})\1+/g;
  let m: RegExpExecArray | null;
  while ((m = repeatRegex.exec(lower)) !== null) {
    mark(m.index, m.index + m[0].length);
  }

  // Ascending / descending alphabet or numeric sequences ("abcdef", "987654").
  i = 0;
  while (i < lower.length - 1) {
    const cls = charClass(lower[i]);
    if (cls === 'other' || charClass(lower[i + 1]) !== cls) {
      i++;
      continue;
    }
    const dir = lower.charCodeAt(i + 1) - lower.charCodeAt(i);
    if (dir !== 1 && dir !== -1) {
      i++;
      continue;
    }
    let j = i + 1;
    while (
      j + 1 < lower.length &&
      charClass(lower[j + 1]) === cls &&
      lower.charCodeAt(j + 1) - lower.charCodeAt(j) === dir
    ) {
      j++;
    }
    if (j - i + 1 >= MIN_PATTERN_LENGTH) mark(i, j + 1);
    i = j + 1;
  }

  return { matched, covered };
}

/**
 * Detects alphabet/numeric sequences, repeated characters, and repeated
 * pattern blocks of at least 4 characters. Returns the longest match or `null`.
 */
export function detectSequenceOrRepeat(input: string): string | null {
  return scanSequenceOrRepeat(input).matched;
}

// ---------------------------------------------------------------------------
// Date / year pattern detection
// ---------------------------------------------------------------------------

function isRealCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

function scanDateOrYear(input: string): PatternScanResult {
  const covered = new Array<boolean>(input.length).fill(false);
  let matched: string | null = null;

  const mark = (start: number, end: number) => {
    const segment = input.slice(start, end);
    if (!matched || segment.length > matched.length) matched = segment;
    for (let i = start; i < end; i++) covered[i] = true;
  };

  // Years 1980-2039.
  const yearRegex = /(?:19[89]\d|20[0-3]\d)/g;
  let ym: RegExpExecArray | null;
  while ((ym = yearRegex.exec(input)) !== null) {
    mark(ym.index, ym.index + ym[0].length);
  }

  // DDMMYYYY / YYYYMMDD 8-digit calendar dates.
  const digitRun = /\d{8,}/g;
  let dm: RegExpExecArray | null;
  while ((dm = digitRun.exec(input)) !== null) {
    const run = dm[0];
    for (let offset = 0; offset + 8 <= run.length; offset++) {
      const win = run.slice(offset, offset + 8);
      const dmy = /^(\d{2})(\d{2})(\d{4})$/.exec(win);
      if (dmy && isRealCalendarDate(Number(dmy[3]), Number(dmy[2]), Number(dmy[1]))) {
        mark(dm.index + offset, dm.index + offset + 8);
      }
      const ymd = /^(\d{4})(\d{2})(\d{2})$/.exec(win);
      if (ymd && isRealCalendarDate(Number(ymd[1]), Number(ymd[2]), Number(ymd[3]))) {
        mark(dm.index + offset, dm.index + offset + 8);
      }
    }
  }

  return { matched, covered };
}

/**
 * Detects year patterns (1980-2039) and full date patterns (DDMMYYYY/YYYYMMDD).
 * Returns the longest match or `null`.
 */
export function detectDateOrYearPattern(input: string): string | null {
  return scanDateOrYear(input).matched;
}

// ---------------------------------------------------------------------------
// Context token detection (username / domain)
// ---------------------------------------------------------------------------

function extractContextTokens(context: PasswordStrengthContext): string[] {
  const tokens = new Set<string>();
  const addToken = (raw: string) => {
    const token = raw.toLowerCase().trim();
    if (token.length >= MIN_PATTERN_LENGTH) tokens.add(token);
  };
  const splitToken = (raw: string) => {
    addToken(raw);
    for (const part of raw.toLowerCase().split(/[^a-z0-9]+/)) {
      addToken(part);
    }
  };

  const username = context.username?.trim();
  if (username) {
    splitToken(username);
    const local = username.split('@')[0];
    if (local) addToken(local);
  }

  const rawUrl = context.url?.trim();
  if (rawUrl) {
    try {
      const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
      const host = new URL(withScheme).hostname.toLowerCase();
      const hostNoWww = host.startsWith('www.') ? host.slice(4) : host;
      addToken(hostNoWww);
      for (const label of hostNoWww.split('.')) addToken(label);
    } catch {
      splitToken(rawUrl);
    }
  }

  return Array.from(tokens).sort((a, b) => b.length - a.length || a.localeCompare(b));
}

/**
 * Returns the context token (from username or URL hostname) contained in the
 * password, or `null` when there is no match. Matches tokens of length >= 4
 * after l33tspeak normalization (e.g. "GitHub2026!" for "github.com").
 */
export function matchesContextToken(
  password: string,
  context?: PasswordStrengthContext,
): string | null {
  if (!context) return null;
  const tokens = extractContextTokens(context);
  if (tokens.length === 0) return null;

  const normalized = normalizeLeetspeak(password);
  const normalizedAlt = normalizeLeetspeakAlt(password);
  const rawLower = password.toLowerCase();

  for (const token of tokens) {
    if (rawLower.includes(token) || normalized.includes(token) || normalizedAlt.includes(token)) {
      return token;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Common password matching
// ---------------------------------------------------------------------------

function findCommonWord(haystack: string): string | null {
  if (COMMON_PASSWORDS.has(haystack)) {
    // Prefer the longest matching substring entry for a stable reason.
    for (const word of COMMON_PASSWORD_SUBSTRINGS) {
      if (haystack.includes(word)) return word;
    }
    return haystack;
  }
  for (const word of COMMON_PASSWORD_SUBSTRINGS) {
    if (haystack.includes(word)) return word;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Effective entropy & detailed evaluation
// ---------------------------------------------------------------------------

function computeCharsetSize(password: string): number {
  let size = 0;
  if (/[a-z]/.test(password)) size += 26;
  if (/[A-Z]/.test(password)) size += 26;
  if (/\d/.test(password)) size += 10;
  if (/[^a-zA-Z0-9]/.test(password)) size += 33;
  return Math.max(size, 1);
}

function countCovered(mask: boolean[]): number {
  let count = 0;
  for (const flag of mask) if (flag) count++;
  return count;
}

/**
 * Pattern-aware offline password strength evaluation. Combines the legacy
 * length/variety/common-word checks with l33tspeak normalization, keyboard
 * walks, sequences/repetition, date patterns, context tokens (username/domain),
 * and an effective-entropy calculation.
 */
export function evaluatePasswordStrengthDetailed(
  password: string,
  context?: PasswordStrengthContext,
): PasswordStrengthResult {
  const length = password.length;

  // 1. Length checks (preserve legacy ordering/reasons).
  if (length < 8) {
    return {
      isWeak: true,
      reasonCode: 'too_short_8',
      reason: 'Shorter than 8 characters',
      effectiveBits: 0,
    };
  }
  if (length < 12) {
    return {
      isWeak: true,
      reasonCode: 'too_short_12',
      reason: 'Shorter than 12 characters',
      effectiveBits: 0,
    };
  }

  // 2. Character variety (3 of 4 classes).
  let variety = 0;
  if (/[a-z]/.test(password)) variety++;
  if (/[A-Z]/.test(password)) variety++;
  if (/\d/.test(password)) variety++;
  if (/[^a-zA-Z0-9]/.test(password)) variety++;
  if (variety < 3) {
    return {
      isWeak: true,
      reasonCode: 'low_variety',
      reason: 'Lacks character variety',
      effectiveBits: 0,
    };
  }

  // 3. Common password substring scans (raw, then l33tspeak-normalized).
  const lower = password.toLowerCase();
  const rawCommon = findCommonWord(lower);
  if (rawCommon) {
    return {
      isWeak: true,
      reasonCode: 'common_password',
      reason: `Contains common pattern "${rawCommon}"`,
      effectiveBits: 0,
    };
  }

  const normalized = normalizeLeetspeak(lower);
  const normalizedAlt = normalizeLeetspeakAlt(lower);
  const leetCommon = normalized !== lower ? findCommonWord(normalized) : null;
  const leetCommonAlt =
    !leetCommon && normalizedAlt !== lower && normalizedAlt !== normalized
      ? findCommonWord(normalizedAlt)
      : null;
  const leetMatch = leetCommon ?? leetCommonAlt;
  if (leetMatch) {
    return {
      isWeak: true,
      reasonCode: 'l33t_common_pattern',
      reason: `Contains leetspeak variant of common pattern "${leetMatch}"`,
      effectiveBits: 0,
    };
  }

  // 4. Context tokens (username / website domain).
  const contextMatch = matchesContextToken(password, context);
  if (contextMatch) {
    return {
      isWeak: true,
      reasonCode: 'contains_username_or_domain',
      reason: `Matches context token "${contextMatch}" from username or website`,
      effectiveBits: 0,
    };
  }

  // 5. Pattern coverage & effective entropy.
  const walk = scanKeyboardWalk(lower);
  const sequence = scanSequenceOrRepeat(lower);
  const date = scanDateOrYear(password);

  const covered = new Array<boolean>(length).fill(false);
  for (let i = 0; i < length; i++) {
    covered[i] =
      Boolean(walk.covered[i]) || Boolean(sequence.covered[i]) || Boolean(date.covered[i]);
  }
  const patternCovered = countCovered(covered);

  const charsetSize = computeCharsetSize(password);
  const bitsPerChar = Math.log2(charsetSize);
  const effectiveLength = Math.max(1, length - patternCovered * 0.8);
  const effectiveBits = Math.round(effectiveLength * bitsPerChar);

  const walkCovered = countCovered(walk.covered);
  const sequenceCovered = countCovered(sequence.covered);
  const criticalPatternCovered = walkCovered + sequenceCovered;
  const criticalRatio = criticalPatternCovered / length;

  if (criticalRatio > CRITICAL_PATTERN_COVERAGE) {
    const isWalk = walkCovered >= sequenceCovered && walk.matched !== null;
    return {
      isWeak: true,
      reasonCode: isWalk ? 'keyboard_walk' : 'sequence_or_repeat',
      reason: isWalk
        ? `Contains keyboard walk "${walk.matched}"`
        : `Contains sequence or repetition "${sequence.matched ?? ''}"`,
      effectiveBits,
    };
  }

  if (effectiveBits < MIN_EFFECTIVE_BITS) {
    return {
      isWeak: true,
      reasonCode: 'low_entropy',
      reason: `Low effective entropy (${effectiveBits} bits)`,
      effectiveBits,
    };
  }

  return {
    isWeak: false,
    reasonCode: null,
    reason: '',
    effectiveBits,
  };
}
