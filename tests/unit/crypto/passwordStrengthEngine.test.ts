import { describe, it, expect } from 'vitest';
import {
  normalizeLeetspeak,
  detectKeyboardWalk,
  detectSequenceOrRepeat,
  detectDateOrYearPattern,
  matchesContextToken,
  evaluatePasswordStrengthDetailed,
} from '../../../src/main/crypto/passwordStrengthEngine';
import { COMMON_PASSWORDS } from '../../../src/main/crypto/commonPasswords';
import { generatePassword } from '../../../src/shared/passwordGenerator';

describe('commonPasswords (v0.13.0)', () => {
  it('contains curated English and Indonesian common passwords', () => {
    expect(COMMON_PASSWORDS.size).toBeGreaterThanOrEqual(800);
    for (const word of [
      'password',
      'qwerty',
      'admin',
      'letmein',
      'welcome',
      'monkey',
      'dragon',
      'master',
      'passw0rd',
      'summer',
      'rahasia',
      'bismillah',
      'indonesia',
      'sayang',
      'jakarta',
    ]) {
      expect(COMMON_PASSWORDS.has(word)).toBe(true);
    }
  });
});

describe('normalizeLeetspeak', () => {
  it('maps common l33tspeak substitutions to lowercase letters', () => {
    expect(normalizeLeetspeak('P@ssw0rd123!')).toBe('passwordi2ei');
    expect(normalizeLeetspeak('Adm1n2026!')).toBe('admin2o26i');
    expect(normalizeLeetspeak('W3lc0me!')).toBe('welcomei');
    expect(normalizeLeetspeak('$4m3')).toBe('same');
  });
});

describe('detectKeyboardWalk', () => {
  it('detects horizontal, diagonal and interleaved keyboard walks forward/backward', () => {
    expect(detectKeyboardWalk('Qwerty12345!')).not.toBeNull();
    expect(detectKeyboardWalk('xx1q2w3e4r5t!A')).toBe('1q2w3e4r5t');
    expect(detectKeyboardWalk('MyZaq12wsx!X')).not.toBeNull();
    expect(detectKeyboardWalk('random-K9#mQ2$xL7')).toBeNull();
  });
});

describe('detectSequenceOrRepeat', () => {
  it('detects alphabet/numeric sequences and repetition patterns', () => {
    expect(detectSequenceOrRepeat('xxabcdef123!')).not.toBeNull();
    expect(detectSequenceOrRepeat('hello987654!')).not.toBeNull();
    expect(detectSequenceOrRepeat('aaaaxY9#')).not.toBeNull();
    expect(detectSequenceOrRepeat('abcabcX9#')).not.toBeNull();
    expect(detectSequenceOrRepeat('vK9#mQ2$xL7@nR4&zT')).toBeNull();
  });
});

describe('detectDateOrYearPattern', () => {
  it('detects years 1980-2039 and DDMMYYYY/YYYYMMDD dates', () => {
    expect(detectDateOrYearPattern('Budi1998!')).toBe('1998');
    expect(detectDateOrYearPattern('user01022025x')).toBe('01022025');
    expect(detectDateOrYearPattern('x20251231y')).toBe('20251231');
    expect(detectDateOrYearPattern('vK9#mQ2$xL7')).toBeNull();
  });
});

describe('matchesContextToken', () => {
  it('matches username or website hostname tokens of at least 4 chars', () => {
    expect(matchesContextToken('GitHub2026!XyZ', { url: 'https://github.com/login' })).toBe(
      'github',
    );
    expect(matchesContextToken('MyBudi1998!XyZ', { username: 'budi@example.com' })).toBe('budi');
    expect(matchesContextToken('xY9#mQ2@zR7', { username: 'budi@example.com' })).toBeNull();
    expect(matchesContextToken('vK9#mQ2$xL7@nR4&zT', { url: 'https://example.com' })).toBeNull();
  });
});

describe('evaluatePasswordStrengthDetailed', () => {
  it('flags common passwords disguised with l33tspeak', () => {
    const result = evaluatePasswordStrengthDetailed('P@ssw0rd123!');
    expect(result.isWeak).toBe(true);
    expect(result.reasonCode).toBe('l33t_common_pattern');
    expect(result.reason).toContain('password');
  });

  it('flags common-word passwords such as Summer2026! and Qwerty12345!', () => {
    expect(evaluatePasswordStrengthDetailed('Summer2026!').isWeak).toBe(true);
    const qwerty = evaluatePasswordStrengthDetailed('Qwerty12345!');
    expect(qwerty.isWeak).toBe(true);
    expect(qwerty.reasonCode).toBe('common_password');
    expect(qwerty.reason).toContain('qwerty');
  });

  it('flags interleaved keyboard walk 1q2w3e4r5t!A as keyboard_walk', () => {
    const result = evaluatePasswordStrengthDetailed('1q2w3e4r5t!A');
    expect(result.isWeak).toBe(true);
    expect(result.reasonCode).toBe('keyboard_walk');
  });

  it('flags short date-like passwords such as Budi1998!', () => {
    const result = evaluatePasswordStrengthDetailed('Budi1998!');
    expect(result.isWeak).toBe(true);
    expect(result.reasonCode).toBe('too_short_12');
  });

  it('flags passwords containing the username or website domain', () => {
    const byDomain = evaluatePasswordStrengthDetailed('GitHub2026!XyZ', {
      url: 'https://github.com',
    });
    expect(byDomain.isWeak).toBe(true);
    expect(byDomain.reasonCode).toBe('contains_username_or_domain');

    const byUser = evaluatePasswordStrengthDetailed('xY9#budiZ7@mQ2', {
      username: 'budi@example.com',
    });
    expect(byUser.isWeak).toBe(true);
    expect(byUser.reasonCode).toBe('contains_username_or_domain');
  });

  it('flags low-variety and sequence-heavy passwords with structured reason codes', () => {
    const noVariety = evaluatePasswordStrengthDetailed('abcdefghijkl');
    expect(noVariety.isWeak).toBe(true);
    expect(noVariety.reasonCode).toBe('low_variety');

    const sequence = evaluatePasswordStrengthDetailed('abcdefgh1234!@');
    expect(sequence.isWeak).toBe(true);
    expect(sequence.reasonCode).toBe('sequence_or_repeat');

    const repeat = evaluatePasswordStrengthDetailed('abcabcabcabc!A');
    expect(repeat.isWeak).toBe(true);
    expect(repeat.reasonCode).toBe('sequence_or_repeat');
  });

  it('does not false-positive on random strong passwords or generated passwords', () => {
    const random = evaluatePasswordStrengthDetailed('vK9#mQ2$xL7@nR4&zT');
    expect(random.isWeak).toBe(false);
    expect(random.reasonCode).toBeNull();
    expect(random.effectiveBits).toBeGreaterThanOrEqual(48);

    const passphrase = evaluatePasswordStrengthDetailed('correct-Horse-Battery-9-Staple');
    expect(passphrase.isWeak).toBe(false);

    for (let i = 0; i < 20; i++) {
      const generated = generatePassword({ length: 20 });
      const result = evaluatePasswordStrengthDetailed(generated);
      expect(result.isWeak).toBe(false);
    }
  });
});
