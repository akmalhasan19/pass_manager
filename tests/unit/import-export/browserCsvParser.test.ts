import { describe, it, expect } from 'vitest';
import {
  ChromeCsvImporter,
  FirefoxCsvImporter,
  extractTitleFromUrl,
  parseEpochMs,
} from '../../../src/main/import-export/parsers/browserCsvParser';
import { ImportFormatError } from '../../../src/main/import-export/importer';
import { createImporterFactoryWithAllDefaults } from '../../../src/main/import-export/registry';

describe('browserCsvParser helpers', () => {
  it('extracts clean titles from URLs and Android package names', () => {
    expect(extractTitleFromUrl('https://accounts.github.com/login')).toBe('accounts.github.com');
    expect(extractTitleFromUrl('https://www.tokopedia.com')).toBe('tokopedia.com');
    expect(extractTitleFromUrl('android://com.example.app/')).toBe('com.example.app');
    expect(extractTitleFromUrl('')).toBe('Untitled');
    expect(extractTitleFromUrl('not a url')).toBe('Untitled');
  });

  it('parses Firefox microsecond epoch timestamps', () => {
    expect(parseEpochMs('1700000000000000')).toBe(1700000000000);
    expect(parseEpochMs('1700000000000')).toBe(1700000000000);
    expect(parseEpochMs('1700000000')).toBe(1700000000000);
    expect(parseEpochMs('')).toBeNull();
    expect(parseEpochMs('abc')).toBeNull();
    expect(parseEpochMs('0')).toBeNull();
  });
});

describe('ChromeCsvImporter', () => {
  it('parses Chrome / Edge / Brave CSV with quoted multiline notes', () => {
    const csv = [
      'name,url,username,password,note',
      'GitHub,https://github.com/login,octocat,gh-secret,"Line one',
      'Line two"',
      'Tokopedia,https://www.tokopedia.com,toko@example.com,toko-pass,',
    ].join('\n');

    const importer = new ChromeCsvImporter();
    expect(importer.format).toBe('chrome-csv');
    const payload = importer.parse(csv);

    expect(payload.items).toHaveLength(2);
    const github = payload.items[0];
    expect(github.title).toBe('GitHub');
    expect(github.url).toBe('https://github.com/login');
    expect(github.username).toBe('octocat');
    expect(github.password).toBe('gh-secret');
    expect(github.notes).toBe('Line one\nLine two');

    const tokopedia = payload.items[1];
    expect(tokopedia.title).toBe('Tokopedia');
    expect(tokopedia.notes).toBeNull();
  });

  it('supports older Chrome exports without a note column and derives titles from URL', () => {
    const csv = ['name,url,username,password', ',https://www.example.com/login,user,pass'].join(
      '\n',
    );

    const payload = new ChromeCsvImporter().parse(csv);
    expect(payload.items).toHaveLength(1);
    expect(payload.items[0].title).toBe('example.com');
  });

  it('keeps Android app credentials and clears the android:// URL', () => {
    const csv = [
      'name,url,username,password,note',
      ',android://com.spotify.music/,android-user,android-pass,',
    ].join('\n');

    const payload = new ChromeCsvImporter().parse(csv);
    expect(payload.items).toHaveLength(1);
    expect(payload.items[0].title).toBe('com.spotify.music');
    expect(payload.items[0].url).toBe('');
    expect(payload.items[0].username).toBe('android-user');
  });

  it('sanitizes dangerous URLs and truncates oversized fields', () => {
    const longTitle = 'T'.repeat(400);
    const csv = [
      'name,url,username,password,note',
      `${longTitle},javascript:alert(1),user,pass,`,
    ].join('\n');

    const payload = new ChromeCsvImporter().parse(csv);
    expect(payload.items[0].url).toBe('');
    expect(payload.items[0].title.length).toBe(255);
  });

  it('rejects empty files and missing required columns', () => {
    expect(() => new ChromeCsvImporter().parse('')).toThrow(ImportFormatError);
    expect(() => new ChromeCsvImporter().parse('name,url\nfoo,https://example.com')).toThrow(
      ImportFormatError,
    );
  });
});

describe('FirefoxCsvImporter', () => {
  const header =
    'url,username,password,httpRealm,formActionOrigin,guid,timeCreated,timeLastUsed,timePasswordChanged';

  it('parses Firefox CSV without a title column and keeps timestamps', () => {
    const csv = [
      header,
      'https://accounts.github.com/login,octocat,gh-secret,,https://github.com,{guid-1},1700000000000000,1700000001000000,1700000002000000',
      'https://www.tokopedia.com,toko@example.com,toko-pass,,https://www.tokopedia.com,{guid-2},1700000003000000,,1700000004000000',
    ].join('\n');

    const importer = new FirefoxCsvImporter();
    expect(importer.format).toBe('firefox-csv');
    const payload = importer.parse(csv);

    expect(payload.items).toHaveLength(2);
    const github = payload.items[0];
    expect(github.title).toBe('accounts.github.com');
    expect(github.username).toBe('octocat');
    expect(github.password).toBe('gh-secret');
    expect(github.url).toBe('https://accounts.github.com/login');
    expect(github.createdAt).toBe(1700000000000);
    expect(github.passwordUpdatedAt).toBe(1700000002000);

    const tokopedia = payload.items[1];
    expect(tokopedia.title).toBe('tokopedia.com');
    expect(tokopedia.passwordUpdatedAt).toBe(1700000004000);
  });

  it('ignores internal chrome://FirefoxAccounts entries', () => {
    const csv = [
      header,
      'chrome://FirefoxAccounts,user,pass,,,{guid-0},1700000000000000,,1700000000000000',
      'https://example.com,user2,pass2,,,{guid-1},1700000000000000,,1700000000000000',
    ].join('\n');

    const payload = new FirefoxCsvImporter().parse(csv);
    expect(payload.items).toHaveLength(1);
    expect(payload.items[0].title).toBe('example.com');
  });

  it('falls back to httpRealm when the URL has no hostname', () => {
    const csv = [
      header,
      'not-a-url,user,pass,My Realm,,{guid-1},1700000000000000,,1700000000000000',
    ].join('\n');

    const payload = new FirefoxCsvImporter().parse(csv);
    expect(payload.items[0].title).toBe('My Realm');
  });

  it('rejects files with no valid data rows', () => {
    expect(() => new FirefoxCsvImporter().parse(header)).toThrow(ImportFormatError);
  });
});

describe('registry browser CSV registration', () => {
  it('registers chrome-csv and firefox-csv in the default factory', () => {
    const factory = createImporterFactoryWithAllDefaults();
    expect(factory.has('chrome-csv')).toBe(true);
    expect(factory.has('firefox-csv')).toBe(true);
    expect(factory.get('chrome-csv').format).toBe('chrome-csv');
    expect(factory.get('firefox-csv').format).toBe('firefox-csv');
  });
});
