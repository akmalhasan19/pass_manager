import { describe, it, expect } from 'vitest';
import {
  analyzeHealth,
  isLocalOrPrivateHost,
  detectInsecureUrls,
  detectDuplicateLogins,
  computeTwoFactorCoverage,
  isExpiryFieldCandidate,
  parseExpiryDate,
  detectExpiringCredentials,
  detectDormantAccounts,
} from '../../../src/main/crypto/passwordHealth';
import type { Item } from '../../../src/shared/types';

function makeItem(
  id: string,
  title: string,
  updatedAt: number,
  overrides: Partial<Item> = {},
): Item {
  return {
    id,
    folderId: 'folder-1',
    title,
    username: 'user@example.com',
    passwordEncrypted: null,
    url: '',
    notesEncrypted: null,
    emoji: null,
    coverImage: null,
    createdAt: updatedAt - 86400000,
    updatedAt,
    passwordUpdatedAt: null,
    isFavorite: false,
    sortOrder: 0,
    otp: null,
    otpSecretEncrypted: null,
    otpPeriod: 30,
    otpDigits: 6,
    otpAlgorithm: 'SHA1',
    lastUsedAt: null,
    useCount: 0,
    ...overrides,
  };
}

const now = Date.now();
const oneDayMs = 24 * 60 * 60 * 1000;

describe('analyzeHealth', () => {
  it('should return an empty report for empty items list', () => {
    const report = analyzeHealth([], new Map());
    expect(report.total).toBe(0);
    expect(report.weak).toBe(0);
    expect(report.reused).toBe(0);
    expect(report.old).toBe(0);
    expect(report.strong).toBe(0);
    expect(report.score).toBe('A');
    expect(report.weakPasswords).toHaveLength(0);
    expect(report.reusedPasswords).toHaveLength(0);
    expect(report.oldPasswords).toHaveLength(0);
  });

  it('should skip items without passwords in the map', () => {
    const items = [makeItem('1', 'No Password', now)];
    const report = analyzeHealth(items, new Map());
    expect(report.total).toBe(1);
    expect(report.weak).toBe(0);
    expect(report.strong).toBe(0);
  });

  it('should detect weak password: shorter than 8 characters', () => {
    const items = [makeItem('1', 'Short PW', now)];
    const passwords = new Map([['1', 'ab']]);
    const report = analyzeHealth(items, passwords);

    expect(report.weak).toBe(1);
    expect(report.strong).toBe(0);
    expect(report.weakPasswords).toHaveLength(1);
    expect(report.weakPasswords[0].reason).toContain('Shorter than 8');
  });

  it('should detect weak password: shorter than 12 characters', () => {
    const items = [makeItem('1', 'Medium', now)];
    const passwords = new Map([['1', 'abcdefgh']]); // 8 chars, only lowercase
    const report = analyzeHealth(items, passwords);

    expect(report.weak).toBe(1);
    expect(report.weakPasswords[0].reason).toContain('Shorter than 12');
  });

  it('should detect weak password: lacks character variety', () => {
    const items = [makeItem('1', 'No Variety', now)];
    // 12+ chars but only lowercase letters
    const passwords = new Map([['1', 'abcdefghijkl']]);
    const report = analyzeHealth(items, passwords);

    expect(report.weak).toBe(1);
    expect(report.weakPasswords[0].reason).toContain('variety');
  });

  it('should detect weak password: contains common pattern "password"', () => {
    const items = [makeItem('1', 'Common', now)];
    const passwords = new Map([['1', 'MyPassword123!']]);
    const report = analyzeHealth(items, passwords);

    expect(report.weak).toBe(1);
    expect(report.weakPasswords[0].reason).toContain('common pattern');
    expect(report.weakPasswords[0].reason).toContain('password');
  });

  it('should detect weak password: contains common pattern "123456"', () => {
    const items = [makeItem('1', 'Common', now)];
    const passwords = new Map([['1', 'abc123456xyz!A']]);
    const report = analyzeHealth(items, passwords);

    expect(report.weak).toBe(1);
    expect(report.weakPasswords[0].reason).toContain('123456');
  });

  it('should detect weak password: contains common pattern "qwerty"', () => {
    const items = [makeItem('1', 'Common', now)];
    const passwords = new Map([['1', 'Qwerty123!@#']]);
    const report = analyzeHealth(items, passwords);

    expect(report.weak).toBe(1);
    expect(report.weakPasswords[0].reason).toContain('qwerty');
  });

  it('should detect weak password: contains "admin"', () => {
    const items = [makeItem('1', 'Admin', now)];
    const passwords = new Map([['1', 'Admin1234!@#$']]);
    const report = analyzeHealth(items, passwords);

    expect(report.weak).toBe(1);
    expect(report.weakPasswords[0].reason).toContain('admin');
  });

  it('should classify a strong password correctly', () => {
    const items = [makeItem('1', 'Strong', now)];
    // 14+ chars, mixed case, numbers, symbols
    const passwords = new Map([['1', 'V3ry$tr0ng!P@ss']]);
    const report = analyzeHealth(items, passwords);

    expect(report.weak).toBe(0);
    expect(report.strong).toBe(1);
  });

  it('should detect reused passwords', () => {
    const items = [
      makeItem('1', 'Item One', now),
      makeItem('2', 'Item Two', now),
      makeItem('3', 'Item Three', now),
    ];
    const passwords = new Map([
      ['1', 'SamePassword123!'],
      ['2', 'SamePassword123!'],
      ['3', 'UniquePassword456!'],
    ]);
    const report = analyzeHealth(items, passwords);

    expect(report.reused).toBe(1);
    expect(report.reusedPasswords).toHaveLength(1);
    expect(report.reusedPasswords[0].count).toBe(2);
    expect(report.reusedPasswords[0].items).toHaveLength(2);
  });

  it('should detect multiple reuse groups', () => {
    const items = [
      makeItem('1', 'A', now),
      makeItem('2', 'B', now),
      makeItem('3', 'C', now),
      makeItem('4', 'D', now),
    ];
    const passwords = new Map([
      ['1', 'SamePassword123!'],
      ['2', 'SamePassword123!'],
      ['3', 'AnotherShared!'],
      ['4', 'AnotherShared!'],
    ]);
    const report = analyzeHealth(items, passwords);

    expect(report.reused).toBe(2);
    expect(report.reusedPasswords).toHaveLength(2);
  });

  it('should detect old passwords (not updated in >90 days)', () => {
    const oldDate = now - 100 * oneDayMs;
    const items = [makeItem('1', 'Old Password', oldDate)];
    const passwords = new Map([['1', 'V3ry$tr0ng!P@ss']]);
    const report = analyzeHealth(items, passwords);

    expect(report.old).toBe(1);
    expect(report.oldPasswords).toHaveLength(1);
    expect(report.oldPasswords[0].daysSinceChange).toBe(100);
  });

  it('should use passwordUpdatedAt for age so metadata edits do not reset outdated status', () => {
    // Item metadata was just touched (updatedAt = now), but the password
    // itself was last changed 100 days ago -> still outdated.
    const passwordChangedAt = now - 100 * oneDayMs;
    const items = [makeItem('1', 'Metadata Edited', now, { passwordUpdatedAt: passwordChangedAt })];
    const passwords = new Map([['1', 'V3ry$tr0ng!P@ss']]);
    const report = analyzeHealth(items, passwords);

    expect(report.old).toBe(1);
    expect(report.oldPasswords).toHaveLength(1);
    expect(report.oldPasswords[0].daysSinceChange).toBe(100);
  });

  it('should not flag a recently changed password as old even when updatedAt is old', () => {
    // updatedAt is stale (e.g. legacy row), but the password changed 10 days ago.
    const passwordChangedAt = now - 10 * oneDayMs;
    const items = [
      makeItem('1', 'Fresh Password', now - 200 * oneDayMs, {
        passwordUpdatedAt: passwordChangedAt,
      }),
    ];
    const passwords = new Map([['1', 'V3ry$tr0ng!P@ss']]);
    const report = analyzeHealth(items, passwords);

    expect(report.old).toBe(0);
    expect(report.oldPasswords).toHaveLength(0);
  });

  it('should fall back to updatedAt when passwordUpdatedAt is null', () => {
    const oldDate = now - 120 * oneDayMs;
    const items = [makeItem('1', 'Legacy Item', oldDate, { passwordUpdatedAt: null })];
    const passwords = new Map([['1', 'V3ry$tr0ng!P@ss']]);
    const report = analyzeHealth(items, passwords);

    expect(report.old).toBe(1);
    expect(report.oldPasswords[0].daysSinceChange).toBe(120);
  });

  it('should not flag recently updated passwords as old', () => {
    const recentDate = now - 10 * oneDayMs;
    const items = [makeItem('1', 'Recent', recentDate)];
    const passwords = new Map([['1', 'V3ry$tr0ng!P@ss']]);
    const report = analyzeHealth(items, passwords);

    expect(report.old).toBe(0);
  });

  it('should respect custom oldDays threshold', () => {
    const sixtyDaysAgo = now - 60 * oneDayMs;
    const items = [makeItem('1', '60 Day Old', sixtyDaysAgo)];
    const passwords = new Map([['1', 'V3ry$tr0ng!P@ss']]);

    // Default 90 days → not old
    const defaultReport = analyzeHealth(items, passwords);
    expect(defaultReport.old).toBe(0);

    // Custom 30 days → old
    const customReport = analyzeHealth(items, passwords, { oldDays: 30 });
    expect(customReport.old).toBe(1);
    expect(customReport.oldPasswords[0].daysSinceChange).toBe(60);
  });

  it('should return score A when all passwords are safe', () => {
    const items = [makeItem('1', 'Safe One', now), makeItem('2', 'Safe Two', now)];
    const passwords = new Map([
      ['1', 'V3ry$tr0ng!P@ss1'],
      ['2', 'An0th3r$tr0ng!P@ss'],
    ]);
    const report = analyzeHealth(items, passwords);

    expect(report.score).toBe('A');
    expect(report.weak).toBe(0);
    expect(report.reused).toBe(0);
  });

  it('should return score B when <=5% weak and no reuse', () => {
    // 1 weak out of 10 = 10% weak (>5%, <=15%) → B
    const items = [
      makeItem('1', 'Strong 1', now),
      makeItem('2', 'Strong 2', now),
      makeItem('3', 'Strong 3', now),
      makeItem('4', 'Strong 4', now),
      makeItem('5', 'Strong 5', now),
      makeItem('6', 'Strong 6', now),
      makeItem('7', 'Strong 7', now),
      makeItem('8', 'Strong 8', now),
      makeItem('9', 'Strong 9', now),
      makeItem('10', 'Weak 1', now),
    ];
    const passwords = new Map([
      ['1', 'V3ry$tr0ng!Un1queA'],
      ['2', 'V3ry$tr0ng!Un1queB'],
      ['3', 'V3ry$tr0ng!Un1queC'],
      ['4', 'V3ry$tr0ng!Un1queD'],
      ['5', 'V3ry$tr0ng!Un1queE'],
      ['6', 'V3ry$tr0ng!Un1queF'],
      ['7', 'V3ry$tr0ng!Un1queG'],
      ['8', 'V3ry$tr0ng!Un1queH'],
      ['9', 'V3ry$tr0ng!Un1queI'],
      ['10', 'short'],
    ]);
    const report = analyzeHealth(items, passwords);
    expect(report.score).toBe('B');
  });

  it('should return score C when >15% weak or reused', () => {
    // 10 items, 2 weak (20%) → C
    const items = [
      makeItem('1', 'Strong 1', now),
      makeItem('2', 'Strong 2', now),
      makeItem('3', 'Strong 3', now),
      makeItem('4', 'Strong 4', now),
      makeItem('5', 'Strong 5', now),
      makeItem('6', 'Strong 6', now),
      makeItem('7', 'Strong 7', now),
      makeItem('8', 'Strong 8', now),
      makeItem('9', 'Weak 1', now),
      makeItem('10', 'Weak 2', now),
    ];
    const passwords = new Map([
      ['1', 'V3ry$tr0ng!P@ssA'],
      ['2', 'V3ry$tr0ng!P@ssB'],
      ['3', 'V3ry$tr0ng!P@ssC'],
      ['4', 'V3ry$tr0ng!P@ssD'],
      ['5', 'V3ry$tr0ng!P@ssE'],
      ['6', 'V3ry$tr0ng!P@ssF'],
      ['7', 'V3ry$tr0ng!P@ssG'],
      ['8', 'V3ry$tr0ng!P@ssH'],
      ['9', 'ab'],
      ['10', 'cd'],
    ]);
    const report = analyzeHealth(items, passwords);
    expect(report.score).toBe('C');
  });

  it('should return score D when >30% weak or reused', () => {
    // 10 items, 4 weak (40%) → D
    const items = [
      makeItem('1', 'Strong 1', now),
      makeItem('2', 'Strong 2', now),
      makeItem('3', 'Strong 3', now),
      makeItem('4', 'Strong 4', now),
      makeItem('5', 'Strong 5', now),
      makeItem('6', 'Strong 6', now),
      makeItem('7', 'Weak 1', now),
      makeItem('8', 'Weak 2', now),
      makeItem('9', 'Weak 3', now),
      makeItem('10', 'Weak 4', now),
    ];
    const passwords = new Map([
      ['1', 'V3ry$tr0ng!P@ssA'],
      ['2', 'V3ry$tr0ng!P@ssB'],
      ['3', 'V3ry$tr0ng!P@ssC'],
      ['4', 'V3ry$tr0ng!P@ssD'],
      ['5', 'V3ry$tr0ng!P@ssE'],
      ['6', 'V3ry$tr0ng!P@ssF'],
      ['7', 'short1'],
      ['8', 'short2'],
      ['9', 'short3'],
      ['10', 'short4'],
    ]);
    const report = analyzeHealth(items, passwords);
    expect(report.score).toBe('D');
  });

  it('should return score F when >50% weak or reused', () => {
    // 10 items, 6 weak (60%) → F
    const items = [
      makeItem('1', 'Strong 1', now),
      makeItem('2', 'Strong 2', now),
      makeItem('3', 'Strong 3', now),
      makeItem('4', 'Strong 4', now),
      makeItem('5', 'Weak 1', now),
      makeItem('6', 'Weak 2', now),
      makeItem('7', 'Weak 3', now),
      makeItem('8', 'Weak 4', now),
      makeItem('9', 'Weak 5', now),
      makeItem('10', 'Weak 6', now),
    ];
    const passwords = new Map([
      ['1', 'V3ry$tr0ng!P@ssA'],
      ['2', 'V3ry$tr0ng!P@ssB'],
      ['3', 'V3ry$tr0ng!P@ssC'],
      ['4', 'V3ry$tr0ng!P@ssD'],
      ['5', 'bad1'],
      ['6', 'bad2'],
      ['7', 'bad3'],
      ['8', 'bad4'],
      ['9', 'bad5'],
      ['10', 'bad6'],
    ]);
    const report = analyzeHealth(items, passwords);
    expect(report.score).toBe('F');
  });

  it('should return score F when >50% reused', () => {
    const items = [
      makeItem('1', 'Item 1', now),
      makeItem('2', 'Item 2', now),
      makeItem('3', 'Item 3', now),
      makeItem('4', 'Item 4', now),
      makeItem('5', 'Item 5', now),
    ];
    const passwords = new Map([
      ['1', 'SharedP@ssw0rd!'],
      ['2', 'SharedP@ssw0rd!'],
      ['3', 'SharedP@ssw0rd!'],
      ['4', 'SharedP@ssw0rd!'],
      ['5', 'UniqueP@ssw0rd!'],
    ]);
    const report = analyzeHealth(items, passwords);
    // 4 out of 5 share same password → reused = 4-1 = 3, ratio 3/5 = 0.6 > 0.5 → F
    expect(report.score).toBe('F');
  });

  it('should count strong passwords correctly', () => {
    const items = [makeItem('1', 'Strong', now), makeItem('2', 'Weak', now)];
    const passwords = new Map([
      ['1', 'vK9#mQ2$xL7@nR4&zT'],
      ['2', 'short'],
    ]);
    const report = analyzeHealth(items, passwords);

    expect(report.strong).toBe(1);
    expect(report.weak).toBe(1);
    expect(report.total).toBe(2);
  });

  it('should include itemId and title in weak password entries', () => {
    const items = [makeItem('item-abc', 'My Bank Account', now)];
    const passwords = new Map([['item-abc', 'weak']]);
    const report = analyzeHealth(items, passwords);

    expect(report.weakPasswords[0].itemId).toBe('item-abc');
    expect(report.weakPasswords[0].title).toBe('My Bank Account');
    expect(report.weakPasswords[0].reason).toBeDefined();
  });

  it('should include itemId and title in reused password entries', () => {
    const items = [makeItem('item-1', 'Service A', now), makeItem('item-2', 'Service B', now)];
    const passwords = new Map([
      ['item-1', 'SamePassword!@#'],
      ['item-2', 'SamePassword!@#'],
    ]);
    const report = analyzeHealth(items, passwords);

    expect(report.reusedPasswords[0].items).toEqual([
      { itemId: 'item-1', title: 'Service A' },
      { itemId: 'item-2', title: 'Service B' },
    ]);
    expect(report.reusedPasswords[0].count).toBe(2);
    expect(report.reusedPasswords[0].hash).toBeDefined();
  });

  it('should include itemId, title, and daysSinceChange in old password entries', () => {
    const oldDate = now - 200 * oneDayMs;
    const items = [makeItem('old-item', 'Old Service', oldDate)];
    const passwords = new Map([['old-item', 'vK9#mQ2$xL7@nR4&zT']]);
    const report = analyzeHealth(items, passwords);

    expect(report.oldPasswords[0].itemId).toBe('old-item');
    expect(report.oldPasswords[0].title).toBe('Old Service');
    expect(report.oldPasswords[0].daysSinceChange).toBe(200);
  });

  it('should handle an item that is both weak and old', () => {
    const oldDate = now - 120 * oneDayMs;
    const items = [makeItem('1', 'Weak & Old', oldDate)];
    const passwords = new Map([['1', 'short']]);
    const report = analyzeHealth(items, passwords);

    expect(report.weak).toBe(1);
    expect(report.old).toBe(1);
    expect(report.weakPasswords).toHaveLength(1);
    expect(report.oldPasswords).toHaveLength(1);
  });

  it('should handle passwords with only uppercase and numbers', () => {
    const items = [makeItem('1', 'Mixed', now)];
    // 12+ chars, uppercase + numbers = 2 variety (needs 3)
    const passwords = new Map([['1', 'ABCDEFGH1234']]);
    const report = analyzeHealth(items, passwords);

    expect(report.weak).toBe(1);
    expect(report.weakPasswords[0].reason).toContain('variety');
  });

  it('should handle passwords with lowercase + numbers + symbols (3 variety, strong)', () => {
    const items = [makeItem('1', 'Good Variety', now)];
    // 12+ chars, lowercase + numbers + symbols = 3 variety
    const passwords = new Map([['1', 'vK9#mQ2$xL7@']]);
    const report = analyzeHealth(items, passwords);

    expect(report.weak).toBe(0);
    expect(report.strong).toBe(1);
  });

  it('should detect common pattern "letmein"', () => {
    const items = [makeItem('1', 'Let Me In', now)];
    const passwords = new Map([['1', 'MyLetMeIn123!@']]);
    const report = analyzeHealth(items, passwords);

    expect(report.weak).toBe(1);
    expect(report.weakPasswords[0].reason).toContain('letmein');
  });

  it('should detect common pattern "welcome"', () => {
    const items = [makeItem('1', 'Welcome', now)];
    const passwords = new Map([['1', 'MyWelcome123!@#']]);
    const report = analyzeHealth(items, passwords);

    expect(report.weak).toBe(1);
    expect(report.weakPasswords[0].reason).toContain('welcome');
  });

  it('should detect common pattern "monkey"', () => {
    const items = [makeItem('1', 'Monkey', now)];
    const passwords = new Map([['1', 'MyMonkey123!@#']]);
    const report = analyzeHealth(items, passwords);

    expect(report.weak).toBe(1);
    expect(report.weakPasswords[0].reason).toContain('monkey');
  });

  it('should detect common pattern "dragon"', () => {
    const items = [makeItem('1', 'Dragon', now)];
    const passwords = new Map([['1', 'MyDragon123!@#']]);
    const report = analyzeHealth(items, passwords);

    expect(report.weak).toBe(1);
    expect(report.weakPasswords[0].reason).toContain('dragon');
  });

  it('should detect common pattern "master"', () => {
    const items = [makeItem('1', 'Master', now)];
    const passwords = new Map([['1', 'MyMaster123!@#']]);
    const report = analyzeHealth(items, passwords);

    expect(report.weak).toBe(1);
    expect(report.weakPasswords[0].reason).toContain('master');
  });

  it('should detect common pattern "passw0rd"', () => {
    const items = [makeItem('1', 'Passw0rd', now)];
    const passwords = new Map([['1', 'MyPassw0rd!@#$']]);
    const report = analyzeHealth(items, passwords);

    expect(report.weak).toBe(1);
    expect(report.weakPasswords[0].reason).toContain('passw0rd');
  });

  it('should return correct total count', () => {
    const items = [
      makeItem('1', 'Item 1', now),
      makeItem('2', 'Item 2', now),
      makeItem('3', 'Item 3', now),
    ];
    const passwords = new Map([
      ['1', 'V3ry$tr0ng!P@ssA'],
      ['2', 'V3ry$tr0ng!P@ssB'],
    ]);
    const report = analyzeHealth(items, passwords);

    expect(report.total).toBe(3);
  });

  it('should produce consistent hashes for reuse detection', () => {
    const items = [makeItem('1', 'First', now), makeItem('2', 'Second', now)];
    const passwords1 = new Map([
      ['1', 'MySecretP@ss!'],
      ['2', 'MySecretP@ss!'],
    ]);
    const report1 = analyzeHealth(items, passwords1);

    const passwords2 = new Map([
      ['1', 'MySecretP@ss!'],
      ['2', 'MySecretP@ss!'],
    ]);
    const report2 = analyzeHealth(items, passwords2);

    expect(report1.reusedPasswords[0].hash).toBe(report2.reusedPasswords[0].hash);
  });
});

// --- v0.8.0 Fase 2: expanded security audit ---

const strongPw = 'vK9#mQ2$xL7@nR4&zT';

describe('isLocalOrPrivateHost (v0.8.0)', () => {
  it.each([
    'localhost',
    'app.localhost',
    '127.0.0.1',
    '::1',
    '0.0.0.0',
    'my-pc.local',
    'router.lan',
    '10.0.0.5',
    '192.168.1.10',
    '172.16.0.1',
    '172.31.255.255',
  ])('treats %s as local/private', (host) => {
    expect(isLocalOrPrivateHost(host)).toBe(true);
  });

  it.each(['example.com', '172.32.0.1', '192.169.0.1', '11.0.0.1', 'sub.example.com'])(
    'treats %s as public',
    (host) => {
      expect(isLocalOrPrivateHost(host)).toBe(false);
    },
  );
});

describe('detectInsecureUrls (v0.8.0)', () => {
  it('flags explicit public http:// URLs on password items', () => {
    const items = [
      makeItem('1', 'Old Site', now, { url: 'http://example.com/login' }),
      makeItem('2', 'Secure Site', now, { url: 'https://example.com/login' }),
    ];
    const passwords = new Map([
      ['1', strongPw],
      ['2', strongPw],
    ]);
    const entries = detectInsecureUrls(items, passwords);

    expect(entries).toEqual([{ itemId: '1', title: 'Old Site', url: 'http://example.com/login' }]);
  });

  it('ignores http:// URLs without an explicit scheme and items without a password', () => {
    const items = [
      makeItem('1', 'No Scheme', now, { url: 'example.com/login' }),
      makeItem('2', 'No Password', now, { url: 'http://example.com/login' }),
    ];
    expect(detectInsecureUrls(items, new Map([['1', strongPw]]))).toEqual([]);
  });

  it('excludes localhost and RFC1918 hosts', () => {
    const items = [
      makeItem('1', 'Local Dev', now, { url: 'http://localhost:3000/login' }),
      makeItem('2', 'Home Router', now, { url: 'http://192.168.1.1/admin' }),
      makeItem('3', 'Docker Net', now, { url: 'http://172.20.0.2:8080/' }),
      makeItem('4', 'mDNS Host', now, { url: 'http://my-server.local/' }),
    ];
    const passwords = new Map(items.map((i) => [i.id, strongPw]));
    expect(detectInsecureUrls(items, passwords)).toEqual([]);
  });

  it('is exposed through analyzeHealth without changing the A–F score', () => {
    const items = [makeItem('1', 'Old Site', now, { url: 'http://example.com/login' })];
    const report = analyzeHealth(items, new Map([['1', strongPw]]));

    expect(report.insecureUrls).toHaveLength(1);
    expect(report.score).toBe('A');
  });
});

describe('detectDuplicateLogins (v0.8.0)', () => {
  it('groups by normalized host and username (www stripped, case-insensitive)', () => {
    const items = [
      makeItem('1', 'GitHub Main', now, {
        url: 'https://www.github.com/login',
        username: 'User@Example.com',
      }),
      makeItem('2', 'GitHub Alt', now, { url: 'github.com', username: ' user@example.com ' }),
      makeItem('3', 'Other', now, { url: 'https://example.com', username: 'user@example.com' }),
    ];
    const groups = detectDuplicateLogins(items);

    expect(groups).toHaveLength(1);
    expect(groups[0].key).toBe('github.com::user@example.com');
    expect(groups[0].domain).toBe('github.com');
    expect(groups[0].username).toBe('user@example.com');
    expect(groups[0].count).toBe(2);
    expect(groups[0].items).toEqual([
      { itemId: '1', title: 'GitHub Main' },
      { itemId: '2', title: 'GitHub Alt' },
    ]);
  });

  it('sorts groups from most to least items and skips incomplete entries', () => {
    const items = [
      makeItem('1', 'A1', now, { url: 'https://a.com', username: 'u' }),
      makeItem('2', 'A2', now, { url: 'https://a.com', username: 'u' }),
      makeItem('3', 'A3', now, { url: 'https://A.COM', username: 'U' }),
      makeItem('4', 'B1', now, { url: 'https://b.com', username: 'u' }),
      makeItem('5', 'B2', now, { url: 'https://www.b.com', username: 'u' }),
      makeItem('6', 'No Username', now, { url: 'https://c.com', username: '  ' }),
      makeItem('7', 'No URL', now, { url: '', username: 'u' }),
    ];
    const groups = detectDuplicateLogins(items);

    expect(groups.map((g) => g.count)).toEqual([3, 2]);
  });

  it('returns an empty list when the vault is empty', () => {
    expect(detectDuplicateLogins([])).toEqual([]);
  });
});

describe('computeTwoFactorCoverage (v0.8.0)', () => {
  const otpEncrypted = new ArrayBuffer(8);

  it('reports 100% coverage for an empty vault', () => {
    expect(computeTwoFactorCoverage([], new Map())).toEqual({
      totalLoginItems: 0,
      withTwoFactor: 0,
      withoutTwoFactor: 0,
      coveragePercent: 100,
      favoritesWithoutTwoFactor: [],
    });
  });

  it('counts login items and excludes pure notes', () => {
    const items = [
      makeItem('1', 'With 2FA', now, { otpSecretEncrypted: otpEncrypted }),
      makeItem('2', 'Without 2FA', now, { url: 'https://example.com' }),
      makeItem('3', 'Pure Note', now),
    ];
    const passwords = new Map([
      ['1', strongPw],
      ['2', strongPw],
    ]);
    const summary = computeTwoFactorCoverage(items, passwords);

    expect(summary.totalLoginItems).toBe(2);
    expect(summary.withTwoFactor).toBe(1);
    expect(summary.withoutTwoFactor).toBe(1);
    expect(summary.coveragePercent).toBe(50);
  });

  it('treats an https URL without a password as a login item and reads otp config', () => {
    const items = [
      makeItem('1', 'URL Only No 2FA', now, { url: 'https://example.com' }),
      makeItem('2', 'URL With OTP', now, {
        url: 'https://example.org',
        otp: { secret: 'JBSWY3DPEHPK3PXP', period: 30, digits: 6, algorithm: 'SHA1' },
      }),
    ];
    const summary = computeTwoFactorCoverage(items, new Map());

    expect(summary.totalLoginItems).toBe(2);
    expect(summary.withTwoFactor).toBe(1);
    expect(summary.coveragePercent).toBe(50);
  });

  it('lists favorite login items without 2FA only', () => {
    const items = [
      makeItem('1', 'Fav No 2FA', now, { isFavorite: true, url: 'https://bank.example.com' }),
      makeItem('2', 'Fav With 2FA', now, { isFavorite: true, otpSecretEncrypted: otpEncrypted }),
      makeItem('3', 'NonFav No 2FA', now, { url: 'https://example.com' }),
      makeItem('4', 'Fav Note', now, { isFavorite: true }),
    ];
    const passwords = new Map([
      ['1', strongPw],
      ['2', strongPw],
      ['3', strongPw],
    ]);
    const summary = computeTwoFactorCoverage(items, passwords);

    expect(summary.favoritesWithoutTwoFactor).toEqual([
      { itemId: '1', title: 'Fav No 2FA', url: 'https://bank.example.com' },
    ]);
  });

  it('is exposed through analyzeHealth with the A–F score unchanged', () => {
    const items = [makeItem('1', 'Fav No 2FA', now, { isFavorite: true })];
    const report = analyzeHealth(items, new Map([['1', strongPw]]));

    expect(report.twoFactorCoverage.totalLoginItems).toBe(1);
    expect(report.twoFactorCoverage.coveragePercent).toBe(0);
    expect(report.twoFactorCoverage.favoritesWithoutTwoFactor).toHaveLength(1);
    expect(report.score).toBe('A');
  });
});

// --- v0.9.0 Fase 5: Credential & Secret Expiry Tracking ---

const fixedNowMs = Date.UTC(2026, 11, 19, 15, 30, 0); // 2026-12-19

function isoDayOffset(days: number, baseMs = fixedNowMs): string {
  return new Date(baseMs + days * oneDayMs).toISOString().slice(0, 10);
}

describe('parseExpiryDate (v0.9.0)', () => {
  it('parses ISO YYYY-MM-DD into isoDate + UTC midnight', () => {
    expect(parseExpiryDate('2026-12-19')).toEqual({
      isoDate: '2026-12-19',
      utcMs: Date.UTC(2026, 11, 19),
    });
    expect(parseExpiryDate('  2027-01-05  ')?.isoDate).toBe('2027-01-05');
  });

  it('parses card formats MM/YY, MM-YY, MM/YYYY and MM-YYYY to the last day of the month', () => {
    expect(parseExpiryDate('08/27')).toEqual({
      isoDate: '2027-08-31',
      utcMs: Date.UTC(2027, 7, 31),
    });
    expect(parseExpiryDate('08-27')?.isoDate).toBe('2027-08-31');
    expect(parseExpiryDate('08/2027')?.isoDate).toBe('2027-08-31');
    expect(parseExpiryDate('08-2027')?.isoDate).toBe('2027-08-31');
    // February leap-year edge (2028 is a leap year).
    expect(parseExpiryDate('02/28')?.isoDate).toBe('2028-02-29');
    expect(parseExpiryDate('12/26')?.isoDate).toBe('2026-12-31');
  });

  it('rejects invalid calendar dates, out-of-range years and malformed input', () => {
    expect(parseExpiryDate('2026-02-31')).toBeNull();
    expect(parseExpiryDate('2026-13-01')).toBeNull();
    expect(parseExpiryDate('2026-00-10')).toBeNull();
    expect(parseExpiryDate('1969-12-31')).toBeNull();
    expect(parseExpiryDate('2101-01-01')).toBeNull();
    expect(parseExpiryDate('13/27')).toBeNull();
    expect(parseExpiryDate('00/27')).toBeNull();
    expect(parseExpiryDate('')).toBeNull();
    expect(parseExpiryDate('   ')).toBeNull();
    expect(parseExpiryDate('next week')).toBeNull();
  });
});

describe('isExpiryFieldCandidate (v0.9.0)', () => {
  it('always rejects hidden and url fields, even with an expiry-like label', () => {
    expect(isExpiryFieldCandidate('hidden', 'Expiry Date')).toBe(false);
    expect(isExpiryFieldCandidate('hidden', 'Token Expiration')).toBe(false);
    expect(isExpiryFieldCandidate('url', 'Valid Until')).toBe(false);
  });

  it('accepts date fields unless their label matches a non-expiry keyword', () => {
    expect(isExpiryFieldCandidate('date', 'Expiry Date')).toBe(true);
    expect(isExpiryFieldCandidate('date', 'SSL Renewal')).toBe(true);
    expect(isExpiryFieldCandidate('date', 'Contract End')).toBe(true);
    expect(isExpiryFieldCandidate('date', 'Birth Date')).toBe(false);
    expect(isExpiryFieldCandidate('date', 'Issued Date')).toBe(false);
    expect(isExpiryFieldCandidate('date', 'Tanggal Lahir')).toBe(false);
    expect(isExpiryFieldCandidate('date', 'Created At')).toBe(false);
  });

  it('accepts text fields only when the label explicitly matches an expiry keyword', () => {
    expect(isExpiryFieldCandidate('text', 'Expiry Date')).toBe(true);
    expect(isExpiryFieldCandidate('text', 'Token Expiration')).toBe(true);
    expect(isExpiryFieldCandidate('text', 'Valid Until')).toBe(true);
    expect(isExpiryFieldCandidate('text', 'Kadaluarsa')).toBe(true);
    expect(isExpiryFieldCandidate('text', 'Rotation Due Date')).toBe(true);
    expect(isExpiryFieldCandidate('text', 'Recovery Email')).toBe(false);
    expect(isExpiryFieldCandidate('text', 'Birth Date')).toBe(false);
  });
});

describe('detectExpiringCredentials (v0.9.0)', () => {
  const items = [
    makeItem('expired', 'Old API Key', fixedNowMs),
    makeItem('today', 'Today Token', fixedNowMs),
    makeItem('soon', 'Soon Cert', fixedNowMs),
    makeItem('edge30', 'Edge Thirty', fixedNowMs),
    makeItem('future31', 'Healthy Cert', fixedNowMs),
    makeItem('invalid', 'Bad Date', fixedNowMs),
  ];

  it('classifies expired vs expiring soon, ignores >30 days and sorts deterministically', () => {
    const summary = detectExpiringCredentials(
      items,
      [
        { itemId: 'expired', fieldLabel: 'Expiry Date', value: isoDayOffset(-10) },
        { itemId: 'today', fieldLabel: 'Expiry Date', value: isoDayOffset(0) },
        { itemId: 'soon', fieldLabel: 'Expiry Date', value: isoDayOffset(10) },
        { itemId: 'edge30', fieldLabel: 'Valid Until', value: isoDayOffset(30) },
        { itemId: 'future31', fieldLabel: 'Expiry Date', value: isoDayOffset(31) },
        { itemId: 'invalid', fieldLabel: 'Expiry Date', value: '2026-02-31' },
      ],
      { nowMs: fixedNowMs },
    );

    expect(summary.expiredCount).toBe(1);
    expect(summary.expiringSoonCount).toBe(3);
    expect(summary.entries.map((entry) => entry.itemId)).toEqual([
      'expired',
      'today',
      'soon',
      'edge30',
    ]);
    expect(summary.entries.map((entry) => entry.daysRemaining)).toEqual([-10, 0, 10, 30]);
    expect(summary.entries[0]).toMatchObject({
      title: 'Old API Key',
      fieldLabel: 'Expiry Date',
      expiresOn: isoDayOffset(-10),
      status: 'expired',
    });
    expect(summary.entries[1].status).toBe('expiring_soon');
    expect(summary.entries[3].fieldLabel).toBe('Valid Until');
  });

  it('normalizes nowMs to UTC midnight and accepts card MM/YYYY values', () => {
    // 2026-12-31 23:59:59 UTC normalizes to 2026-12-31 00:00:00 UTC, so
    // 2027-01-31 is exactly 31 days away (not 30 when time-of-day is kept).
    const summary = detectExpiringCredentials(
      [makeItem('card', 'Credit Card', fixedNowMs)],
      [{ itemId: 'card', fieldLabel: 'Expiry Date', value: '01/2027' }],
      { nowMs: Date.UTC(2026, 11, 31, 23, 59, 59), soonDays: 31 },
    );

    expect(summary.entries).toHaveLength(1);
    expect(summary.entries[0].expiresOn).toBe('2027-01-31');
    expect(summary.entries[0].daysRemaining).toBe(31);
    expect(summary.expiringSoonCount).toBe(1);
    expect(summary.expiredCount).toBe(0);

    // With the default 30-day window the same date is healthy (not listed).
    const healthy = detectExpiringCredentials(
      [makeItem('card', 'Credit Card', fixedNowMs)],
      [{ itemId: 'card', fieldLabel: 'Expiry Date', value: '01/2027' }],
      { nowMs: Date.UTC(2026, 11, 31, 23, 59, 59) },
    );
    expect(healthy.entries).toEqual([]);
  });

  it('uses title.localeCompare as tie-breaker for equal daysRemaining', () => {
    const tieItems = [makeItem('b', 'Beta', fixedNowMs), makeItem('a', 'Alpha', fixedNowMs)];
    const summary = detectExpiringCredentials(
      tieItems,
      [
        { itemId: 'b', fieldLabel: 'Expiry Date', value: isoDayOffset(5) },
        { itemId: 'a', fieldLabel: 'Expiry Date', value: isoDayOffset(5) },
      ],
      { nowMs: fixedNowMs },
    );

    expect(summary.entries.map((entry) => entry.title)).toEqual(['Alpha', 'Beta']);
  });

  it('ignores field entries for unknown items and respects a custom soonDays', () => {
    const summary = detectExpiringCredentials(
      [makeItem('1', 'Known', fixedNowMs)],
      [
        { itemId: 'missing', fieldLabel: 'Expiry Date', value: isoDayOffset(1) },
        { itemId: '1', fieldLabel: 'Expiry Date', value: isoDayOffset(20) },
      ],
      { nowMs: fixedNowMs, soonDays: 10 },
    );

    expect(summary.entries).toEqual([]);
    expect(summary.expiredCount).toBe(0);
    expect(summary.expiringSoonCount).toBe(0);
  });
});

describe('analyzeHealth expiry integration (v0.9.0)', () => {
  it('returns expiringCredentials additively without changing the A–F score', () => {
    const items = [makeItem('1', 'Expired Key', fixedNowMs)];
    const report = analyzeHealth(items, new Map([['1', strongPw]]), {
      nowMs: fixedNowMs,
      customDateFields: [{ itemId: '1', fieldLabel: 'Expiry Date', value: isoDayOffset(-5) }],
    });

    expect(report.score).toBe('A');
    expect(report.expiringCredentials.expiredCount).toBe(1);
    expect(report.expiringCredentials.entries[0].status).toBe('expired');
    expect(report.expiringCredentials.entries[0].daysRemaining).toBe(-5);
  });

  it('returns an empty expiringCredentials summary when no date fields are provided', () => {
    const report = analyzeHealth([makeItem('1', 'Safe', now)], new Map([['1', strongPw]]));
    expect(report.expiringCredentials).toEqual({
      expiredCount: 0,
      expiringSoonCount: 0,
      entries: [],
    });
  });
});

describe('detectDormantAccounts (v0.16.0)', () => {
  const fixedNow = 2_000_000_000_000;
  const fakePassword = new ArrayBuffer(32);

  it('flags accounts inactive beyond the threshold using lastUsedAt ?? createdAt, longest first', () => {
    const items = [
      makeItem('used', 'Used Old', fixedNow - oneDayMs, {
        passwordEncrypted: fakePassword,
        lastUsedAt: fixedNow - 200 * oneDayMs,
        createdAt: fixedNow - 500 * oneDayMs,
      }),
      makeItem('created', 'Created Old', fixedNow - oneDayMs, {
        passwordEncrypted: fakePassword,
        lastUsedAt: null,
        createdAt: fixedNow - 400 * oneDayMs,
      }),
      makeItem('recent', 'Recent', fixedNow - oneDayMs, {
        passwordEncrypted: fakePassword,
        lastUsedAt: fixedNow - 10 * oneDayMs,
        createdAt: fixedNow - 400 * oneDayMs,
      }),
    ];

    const dormant = detectDormantAccounts(items, { dormantDays: 150, nowMs: fixedNow });
    expect(dormant.map((entry) => entry.itemId)).toEqual(['created', 'used']);
    expect(dormant[0].referenceTimestamp).toBe(fixedNow - 400 * oneDayMs);
    expect(dormant[0].lastUsedAt).toBeNull();
    expect(dormant[0].daysInactive).toBe(400);
    expect(dormant[1].referenceTimestamp).toBe(fixedNow - 200 * oneDayMs);
    expect(dormant[1].daysInactive).toBe(200);
  });

  it('excludes pure secure notes and includes OTP-only items', () => {
    const items = [
      makeItem('note', 'Secure Note', fixedNow - oneDayMs, {
        passwordEncrypted: null,
        otpSecretEncrypted: null,
        createdAt: fixedNow - 800 * oneDayMs,
      }),
      makeItem('otp', 'OTP Only', fixedNow - oneDayMs, {
        passwordEncrypted: null,
        otpSecretEncrypted: new ArrayBuffer(16),
        createdAt: fixedNow - 500 * oneDayMs,
      }),
    ];

    const dormant = detectDormantAccounts(items, { dormantDays: 365, nowMs: fixedNow });
    expect(dormant.map((entry) => entry.itemId)).toEqual(['otp']);
  });

  it('respects a custom threshold and the strict > boundary', () => {
    const items = [
      makeItem('exact', 'Exact Threshold', fixedNow - oneDayMs, {
        passwordEncrypted: fakePassword,
        createdAt: fixedNow - 90 * oneDayMs,
      }),
      makeItem('over', 'Over Threshold', fixedNow - oneDayMs, {
        passwordEncrypted: fakePassword,
        createdAt: fixedNow - 91 * oneDayMs,
      }),
    ];

    const dormant = detectDormantAccounts(items, { dormantDays: 90, nowMs: fixedNow });
    expect(dormant.map((entry) => entry.itemId)).toEqual(['over']);
  });

  it('is exposed through analyzeHealth without changing the A-F score', () => {
    const recent = makeItem('a', 'Recent Login', fixedNow - oneDayMs, {
      passwordEncrypted: fakePassword,
      lastUsedAt: fixedNow - oneDayMs,
    });
    const dormantItem = makeItem('b', 'Dormant Login', fixedNow - oneDayMs, {
      passwordEncrypted: fakePassword,
      lastUsedAt: fixedNow - 400 * oneDayMs,
    });
    // Distinct strong passwords so reuse detection cannot affect the score.
    const passwords = new Map([
      ['a', strongPw],
      ['b', 'pW4^tY8!bN3@cV6#hJ'],
    ]);

    const withRecentOnly = analyzeHealth([recent], passwords, { nowMs: fixedNow });
    const withDormant = analyzeHealth([recent, dormantItem], passwords, { nowMs: fixedNow });

    expect(withDormant.score).toBe(withRecentOnly.score);
    expect(withDormant.dormantAccounts.map((entry) => entry.itemId)).toEqual(['b']);
  });
});
