import { describe, it, expect } from 'vitest';
import {
  HEADER_ALIASES,
  buildAutoMapping,
} from '../../../src/renderer/components/import-export/ColumnMapper';
import { detectBrowserCsvFormat } from '../../../src/renderer/components/import-export/csvFormatDetect';

describe('ColumnMapper auto-mapping aliases', () => {
  it('maps Chrome / Edge / Brave headers to SecurePass fields', () => {
    const mapping = buildAutoMapping(['name', 'url', 'username', 'password', 'note']);
    expect(mapping).toEqual({
      title: 'name',
      username: 'username',
      password: 'password',
      url: 'url',
      notes: 'note',
    });
  });

  it('prefers exact matches before aliases', () => {
    const mapping = buildAutoMapping(['title', 'name', 'login', 'username', 'pwd', 'password']);
    expect(mapping.title).toBe('title');
    expect(mapping.username).toBe('username');
    expect(mapping.password).toBe('password');
  });

  it('never maps one CSV column to two fields', () => {
    const mapping = buildAutoMapping(['name', 'url', 'username', 'password']);
    const values = Object.values(mapping).filter(Boolean);
    expect(new Set(values).size).toBe(values.length);
  });

  it('maps common aliases for every field', () => {
    const mapping = buildAutoMapping([
      'website name',
      'email',
      'secret',
      'website',
      'comment',
      'category',
    ]);
    expect(mapping).toEqual({
      title: 'website name',
      username: 'email',
      password: 'secret',
      url: 'website',
      notes: 'comment',
      tags: 'category',
    });
    expect(HEADER_ALIASES.title).toContain('name');
    expect(HEADER_ALIASES.notes).toContain('note');
  });
});

describe('detectBrowserCsvFormat', () => {
  it('detects Firefox and Chrome headers', () => {
    expect(
      detectBrowserCsvFormat(
        'url,username,password,httpRealm,formActionOrigin,guid,timeCreated,timeLastUsed,timePasswordChanged\n',
      ),
    ).toBe('firefox-csv');
    expect(detectBrowserCsvFormat('name,url,username,password,note\n')).toBe('chrome-csv');
    expect(detectBrowserCsvFormat('title,username,password,url,notes,tags\n')).toBeNull();
  });
});
