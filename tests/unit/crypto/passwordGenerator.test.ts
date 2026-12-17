import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  generatePassword,
  calculateEntropy,
  evaluateStrength,
} from '../../../src/main/crypto/passwordGenerator';
import {
  randomIntUnbiased,
  generatePassphrase,
  calculatePassphraseEntropy,
  normalizePassphraseOptions,
} from '../../../src/shared/passwordGenerator';
import { EFF_SHORT_WORDLIST } from '../../../src/shared/wordlists/effShortWordlist';

describe('generatePassword', () => {
  it('should return a password of default length (20)', () => {
    const pw = generatePassword();
    expect(pw).toHaveLength(20);
  });

  it('should return a password of specified length', () => {
    const pw = generatePassword({ length: 32 });
    expect(pw).toHaveLength(32);
  });

  it('should return a password of minimum length', () => {
    const pw = generatePassword({ length: 4 });
    expect(pw).toHaveLength(4);
  });

  it('should return a password of maximum length', () => {
    const pw = generatePassword({ length: 128 });
    expect(pw).toHaveLength(128);
  });

  it('should only contain uppercase characters when only uppercase is selected', () => {
    const pw = generatePassword({
      length: 100,
      uppercase: true,
      lowercase: false,
      numbers: false,
      symbols: false,
    });
    expect(pw).toMatch(/^[A-Z]+$/);
  });

  it('should only contain lowercase characters when only lowercase is selected', () => {
    const pw = generatePassword({
      length: 100,
      uppercase: false,
      lowercase: true,
      numbers: false,
      symbols: false,
    });
    expect(pw).toMatch(/^[a-z]+$/);
  });

  it('should only contain numbers when only numbers is selected', () => {
    const pw = generatePassword({
      length: 100,
      uppercase: false,
      lowercase: false,
      numbers: true,
      symbols: false,
    });
    expect(pw).toMatch(/^[2-9]+$/);
  });

  it('should only contain symbols when only symbols is selected', () => {
    const pw = generatePassword({
      length: 100,
      uppercase: false,
      lowercase: false,
      numbers: false,
      symbols: true,
    });
    expect(pw).toMatch(/^[!@#$%^&*()_+\-=[\]{}|;:,.<>?~]+$/);
  });

  it('should exclude ambiguous characters when excludeAmbiguous is true', () => {
    for (let i = 0; i < 50; i++) {
      const pw = generatePassword({ length: 50, excludeAmbiguous: true });
      expect(pw).not.toContain('0');
      expect(pw).not.toContain('O');
      expect(pw).not.toContain('1');
      expect(pw).not.toContain('l');
      expect(pw).not.toContain('I');
    }
  });

  it('should not mutate character sets when excludeAmbiguous is false', () => {
    const pw = generatePassword({ excludeAmbiguous: false });
    expect(pw).toHaveLength(20);
  });

  it('should produce different passwords on each call', () => {
    const passwords = new Set<string>();
    for (let i = 0; i < 20; i++) {
      passwords.add(generatePassword({ length: 32 }));
    }
    expect(passwords.size).toBeGreaterThan(15);
  });

  it('should fall back to lowercase+numbers when no char set is selected', () => {
    const pw = generatePassword({
      length: 50,
      uppercase: false,
      lowercase: false,
      numbers: false,
      symbols: false,
    });
    expect(pw).toMatch(/^[a-z2-9]+$/);
  });

  it('should not return empty string for any valid length', () => {
    const pw = generatePassword({ length: 1 });
    expect(pw).toHaveLength(1);
  });
});

describe('calculateEntropy', () => {
  it('should return 0 for empty string', () => {
    expect(calculateEntropy('')).toBe(0);
  });

  it('should return correct entropy for lowercase-only password', () => {
    const entropy = calculateEntropy('abcdefgh');
    expect(entropy).toBeCloseTo(Math.log2(26) * 8, 1);
  });

  it('should return correct entropy for mixed-case password', () => {
    const entropy = calculateEntropy('AbCdEfG');
    expect(entropy).toBeCloseTo(Math.log2(52) * 7, 1);
  });

  it('should return correct entropy for full-complexity password', () => {
    const entropy = calculateEntropy('Ab1!xY9#');
    expect(entropy).toBeCloseTo(Math.log2(95) * 8, 1);
  });

  it('should be higher for longer passwords', () => {
    const short = calculateEntropy('abc');
    const long = calculateEntropy('abcdefghij');
    expect(long).toBeGreaterThan(short);
  });

  it('should be higher for more complex character sets', () => {
    const onlyLower = calculateEntropy('password');
    const mixed = calculateEntropy('P4ssw0rd!');
    expect(mixed).toBeGreaterThan(onlyLower);
  });
});

describe('evaluateStrength', () => {
  it('should return score 0 (Very Weak) for very short passwords', () => {
    const result = evaluateStrength('ab');
    expect(result.score).toBe(0);
    expect(result.label).toBe('Very Weak');
    expect(result.entropy).toBe(Math.round(calculateEntropy('ab')));
  });

  it('should return score 1 (Weak) for short simple passwords', () => {
    const result = evaluateStrength('passw0');
    expect(result.score).toBe(1);
    expect(result.label).toBe('Weak');
  });

  it('should return score 2 (Fair) for medium passwords', () => {
    const result = evaluateStrength('passw0rd12');
    expect(result.score).toBe(2);
    expect(result.label).toBe('Fair');
  });

  it('should return score 3 (Strong) for longer passwords', () => {
    const result = evaluateStrength('P4ssw0rd!Exam');
    expect(result.score).toBe(3);
    expect(result.label).toBe('Strong');
  });

  it('should return score 4 (Very Strong) for long complex passwords', () => {
    const result = evaluateStrength('P4ssw0rd!Ex@mpl3Str0ng!');
    expect(result.score).toBe(4);
    expect(result.label).toBe('Very Strong');
  });

  it('should include entropy in the result', () => {
    const result = evaluateStrength('HelloWorld123!');
    expect(result.entropy).toBeGreaterThan(0);
    expect(typeof result.score).toBe('number');
    expect(typeof result.label).toBe('string');
  });

  it('should return score 0 for entropy < 28 even if length >= 6', () => {
    const result = evaluateStrength('123456');
    expect(result.score).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Fase 4: unbiased randomness, guaranteed classes, passphrase generation
// ---------------------------------------------------------------------------

describe('randomIntUnbiased (Fase 4)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns 0 for maxExclusive <= 1', () => {
    expect(randomIntUnbiased(1)).toBe(0);
    expect(randomIntUnbiased(0)).toBe(0);
  });

  it('always stays within [0, maxExclusive)', () => {
    for (const max of [2, 3, 10, 100, 1296, 100000]) {
      for (let i = 0; i < 250; i++) {
        const value = randomIntUnbiased(max);
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThan(max);
      }
    }
  });

  it('rejects values at or above the rejection limit instead of modding them', () => {
    // For max=10: limit = 2^32 - (2^32 % 10) = 4294967290.
    // 0xFFFFFFFF (4294967295) must be rejected; the next draw wins.
    const draws = [0xffffffff, 7];
    let call = 0;
    const spy = vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(((
      arr: Uint32Array,
    ) => {
      arr[0] = draws[Math.min(call, draws.length - 1)];
      call += 1;
      return arr;
    }) as typeof globalThis.crypto.getRandomValues);

    expect(randomIntUnbiased(10)).toBe(7);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('distributes roughly uniformly over a large sample', () => {
    const buckets = new Array<number>(10).fill(0);
    const samples = 20000;
    for (let i = 0; i < samples; i++) {
      buckets[randomIntUnbiased(10)] += 1;
    }
    for (const count of buckets) {
      // Expected 2000 per bucket; generous bounds keep this non-flaky.
      expect(count).toBeGreaterThan(1500);
      expect(count).toBeLessThan(2500);
    }
  });
});

describe('generatePassword guaranteed character classes (Fase 4)', () => {
  it('guarantees every active class for lengths 4..16', () => {
    for (let length = 4; length <= 16; length++) {
      for (let i = 0; i < 40; i++) {
        const pw = generatePassword({ length });
        expect(pw).toHaveLength(length);
        expect(pw).toMatch(/[A-Z]/);
        expect(pw).toMatch(/[a-z]/);
        expect(pw).toMatch(/[0-9]/);
        expect(pw).toMatch(/[!@#$%^&*()_+\-=[\]{}|;:,.<>?~]/);
      }
    }
  });

  it('guarantees only the active classes when a subset is selected', () => {
    for (let i = 0; i < 40; i++) {
      const pw = generatePassword({
        length: 6,
        uppercase: true,
        lowercase: true,
        numbers: false,
        symbols: false,
      });
      expect(pw).toMatch(/[A-Z]/);
      expect(pw).toMatch(/[a-z]/);
      expect(pw).not.toMatch(/[0-9]/);
    }
  });
});

describe('EFF short wordlist (Fase 4)', () => {
  it('contains exactly 1296 unique words', () => {
    expect(EFF_SHORT_WORDLIST).toHaveLength(1296);
    expect(new Set(EFF_SHORT_WORDLIST).size).toBe(1296);
    for (const word of EFF_SHORT_WORDLIST) {
      expect(word).toMatch(/^[a-z]+(-[a-z]+)*$/);
    }
  });
});

describe('generatePassphrase (Fase 4)', () => {
  it('generates the default 5-word capitalized passphrase with exactly one number', () => {
    const result = generatePassphrase({ separator: '_' });
    const words = result.value.split('_');

    expect(words).toHaveLength(5);
    for (const word of words) {
      expect(word).toMatch(/^[A-Z][a-z-]*\d*$/);
    }
    const withNumber = words.filter((word) => /\d$/.test(word));
    expect(withNumber).toHaveLength(1);

    const expectedEntropy = writeExpectedEntropy(5, true);
    expect(result.entropyBits).toBe(Math.round(expectedEntropy));
    // 5 * log2(1296) + log2(100) + log2(5) ≈ 60.7 bits -> Strong band.
    expect(result.score).toBe(3);
    expect(result.label).toBe('Strong');
  });

  it('clamps wordCount into the 3..10 range', () => {
    expect(generatePassphrase({ wordCount: 100, separator: '_' }).value.split('_')).toHaveLength(
      10,
    );
    expect(generatePassphrase({ wordCount: 1, separator: '_' }).value.split('_')).toHaveLength(3);
    expect(generatePassphrase({ wordCount: 7, separator: '_' }).value.split('_')).toHaveLength(7);
  });

  it('honors capitalize=false and includeNumber=false', () => {
    const result = generatePassphrase({
      wordCount: 4,
      separator: '_',
      capitalize: false,
      includeNumber: false,
    });
    const words = result.value.split('_');

    expect(words).toHaveLength(4);
    for (const word of words) {
      expect(word).toMatch(/^[a-z]/);
    }
    expect(result.value).not.toMatch(/[0-9]/);
    expect(result.entropyBits).toBe(Math.round(writeExpectedEntropy(4, false)));
  });

  it('supports the empty separator', () => {
    const result = generatePassphrase({
      wordCount: 5,
      separator: '',
      capitalize: false,
      includeNumber: false,
    });
    expect(result.value).toMatch(/^[a-z-]+$/);
    expect(result.entropyBits).toBe(Math.round(writeExpectedEntropy(5, false)));
  });

  it('produces varied passphrases across calls', () => {
    const values = new Set<string>();
    for (let i = 0; i < 20; i++) {
      values.add(generatePassphrase().value);
    }
    expect(values.size).toBeGreaterThan(15);
  });
});

describe('passphrase entropy & normalization (Fase 4)', () => {
  it('matches wordCount * log2(1296) (+ log2(100) + log2(wordCount) with a number)', () => {
    expect(
      calculatePassphraseEntropy({
        wordCount: 5,
        separator: '-',
        capitalize: true,
        includeNumber: false,
      }),
    ).toBeCloseTo(5 * Math.log2(1296), 10);
    expect(
      calculatePassphraseEntropy({
        wordCount: 5,
        separator: '-',
        capitalize: true,
        includeNumber: true,
      }),
    ).toBeCloseTo(5 * Math.log2(1296) + Math.log2(100) + Math.log2(5), 10);
    expect(
      calculatePassphraseEntropy({
        wordCount: 7,
        separator: ' ',
        capitalize: false,
        includeNumber: true,
      }),
    ).toBeCloseTo(7 * Math.log2(1296) + Math.log2(100) + Math.log2(7), 10);
  });

  it('normalizes invalid options to safe defaults', () => {
    expect(normalizePassphraseOptions({ wordCount: 999 })).toMatchObject({ wordCount: 10 });
    expect(normalizePassphraseOptions({ wordCount: Number.NaN })).toMatchObject({ wordCount: 5 });
    expect(normalizePassphraseOptions({ wordCount: 4.9 })).toMatchObject({ wordCount: 4 });
    // @ts-expect-error runtime garbage must fall back to the default separator
    expect(normalizePassphraseOptions({ separator: '|' }).separator).toBe('-');
    expect(normalizePassphraseOptions({}).separator).toBe('-');
    expect(normalizePassphraseOptions({ separator: '' }).separator).toBe('');
    expect(normalizePassphraseOptions({}).capitalize).toBe(true);
    expect(normalizePassphraseOptions({}).includeNumber).toBe(true);
    // @ts-expect-error runtime garbage must fall back to defaults
    expect(normalizePassphraseOptions({ capitalize: 'yes' }).capitalize).toBe(true);
  });
});

/** Reference entropy used by the assertions above (design formula). */
function writeExpectedEntropy(wordCount: number, includeNumber: boolean): number {
  let entropy = wordCount * Math.log2(1296);
  if (includeNumber) {
    entropy += Math.log2(100) + Math.log2(wordCount);
  }
  return entropy;
}
