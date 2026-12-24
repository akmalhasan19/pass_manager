import { describe, it, expect } from 'vitest';
import {
  appendOperatorToQuery,
  formatOperatorToken,
  parseSearchQuery,
  removeOperatorFromQuery,
  tokenizeSearchQuery,
} from '../../../src/shared/searchQueryParser';

describe('searchQueryParser', () => {
  it('returns an empty structure for empty or whitespace queries', () => {
    for (const raw of ['', '   ', '\t\n']) {
      const parsed = parseSearchQuery(raw);
      expect(parsed.hasOperators).toBe(false);
      expect(parsed.freeTextTokens).toEqual([]);
      expect(parsed.tags).toEqual([]);
      expect(parsed.has).toEqual([]);
      expect(parsed.is).toEqual([]);
    }
  });

  it('parses all supported operators', () => {
    const parsed = parseSearchQuery(
      'tag:work in:banking has:2fa has:password is:fav url:github.com',
    );
    expect(parsed.hasOperators).toBe(true);
    expect(parsed.tags).toEqual(['work']);
    expect(parsed.folders).toEqual(['banking']);
    expect(parsed.has).toEqual(['2fa', 'password']);
    expect(parsed.is).toEqual(['fav']);
    expect(parsed.urls).toEqual(['github.com']);
    expect(parsed.freeTextTokens).toEqual([]);
  });

  it('accepts every has: and is: filter value', () => {
    const parsed = parseSearchQuery(
      'has:2fa has:notes has:attachments has:fields has:password is:fav is:favorite is:dormant',
    );
    expect(parsed.has).toEqual(['2fa', 'notes', 'attachments', 'fields', 'password']);
    expect(parsed.is).toEqual(['fav', 'favorite', 'dormant']);
  });

  it('parses negated operators into exclude* buckets', () => {
    const parsed = parseSearchQuery(
      '-tag:old -in:Archive -has:notes -is:fav -url:example.com keep',
    );
    expect(parsed.hasOperators).toBe(true);
    expect(parsed.excludeTags).toEqual(['old']);
    expect(parsed.excludeFolders).toEqual(['Archive']);
    expect(parsed.excludeHas).toEqual(['notes']);
    expect(parsed.excludeIs).toEqual(['fav']);
    expect(parsed.excludeUrls).toEqual(['example.com']);
    expect(parsed.freeTextTokens).toEqual(['keep']);
    expect(parsed.tags).toEqual([]);
  });

  it('parses quoted values with spaces and keeps quotes out of the value', () => {
    const parsed = parseSearchQuery('in:"Work Apps" tag:"high priority" -in:\'Old Stuff\'');
    expect(parsed.folders).toEqual(['Work Apps']);
    expect(parsed.tags).toEqual(['high priority']);
    expect(parsed.excludeFolders).toEqual(['Old Stuff']);
    expect(parsed.hasOperators).toBe(true);
  });

  it('tokenizes quote-aware while preserving raw quotes', () => {
    expect(tokenizeSearchQuery('tag:"high priority"  in:"Work Apps" alpha')).toEqual([
      'tag:"high priority"',
      'in:"Work Apps"',
      'alpha',
    ]);
  });

  it('falls back to free text for unknown operators, URLs, hosts and invalid values', () => {
    const parsed = parseSearchQuery(
      'https://example.com foo:bar localhost:3000 has:unknown is:unknown tag:',
    );
    expect(parsed.hasOperators).toBe(false);
    expect(parsed.freeTextTokens).toEqual([
      'https://example.com',
      'foo:bar',
      'localhost:3000',
      'has:unknown',
      'is:unknown',
      'tag:',
    ]);
  });

  it('handles malformed quotes without throwing', () => {
    const parsed = parseSearchQuery('tag:"unterminated value');
    expect(parsed.hasOperators).toBe(true);
    expect(parsed.tags).toEqual(['unterminated value']);
    expect(parsed.freeTextTokens).toEqual([]);

    const dangling = parseSearchQuery('tag:value"');
    expect(dangling.tags).toEqual(['value']);

    const stray = parseSearchQuery('"just text');
    expect(stray.freeTextTokens).toEqual(['just text']);
  });

  it('normalizes operator keys and has/is values case-insensitively', () => {
    const parsed = parseSearchQuery('TAG:Work HAS:2FA IS:Fav');
    expect(parsed.tags).toEqual(['Work']);
    expect(parsed.has).toEqual(['2fa']);
    expect(parsed.is).toEqual(['fav']);
  });

  it('supports a URL operator containing a full URL value', () => {
    const parsed = parseSearchQuery('url:https://github.com/acme');
    expect(parsed.hasOperators).toBe(true);
    expect(parsed.urls).toEqual(['https://github.com/acme']);
    expect(parsed.freeTextTokens).toEqual([]);
  });

  describe('query manipulation helpers', () => {
    it('removes a single operator token while keeping the rest intact', () => {
      const raw = 'tag:work in:"Work Apps" github';
      expect(removeOperatorFromQuery(raw, 'in:"Work Apps"')).toBe('tag:work github');
      expect(removeOperatorFromQuery(raw, 'tag:work')).toBe('in:"Work Apps" github');
    });

    it('leaves the query unchanged when the operator token is absent', () => {
      expect(removeOperatorFromQuery('tag:work github', 'tag:prod')).toBe('tag:work github');
      expect(removeOperatorFromQuery('tag:work', '')).toBe('tag:work');
    });

    it('removes only the first matching duplicate token', () => {
      expect(removeOperatorFromQuery('tag:work tag:work github', 'tag:work')).toBe(
        'tag:work github',
      );
    });

    it('appends operator tokens and skips duplicates', () => {
      expect(appendOperatorToQuery('github', 'has:2fa')).toBe('github has:2fa');
      expect(appendOperatorToQuery('', 'has:2fa')).toBe('has:2fa');
      expect(appendOperatorToQuery('github has:2fa', 'has:2fa')).toBe('github has:2fa');
      expect(appendOperatorToQuery('github ', '  ')).toBe('github');
    });

    it('formats operator tokens with quotes when needed and round-trips through the parser', () => {
      const formatted = formatOperatorToken('in', 'Work Apps');
      expect(formatted).toBe('in:"Work Apps"');
      const parsed = parseSearchQuery(formatted);
      expect(parsed.folders).toEqual(['Work Apps']);

      expect(formatOperatorToken('has', '2fa', true)).toBe('-has:2fa');
      expect(parseSearchQuery(formatOperatorToken('has', '2fa', true)).excludeHas).toEqual(['2fa']);
    });
  });

  it('parses very long input in linear time without errors', () => {
    const longFreeText = 'a'.repeat(100_000);
    const parsedFree = parseSearchQuery(longFreeText);
    expect(parsedFree.freeTextTokens).toHaveLength(1);
    expect(parsedFree.freeTextTokens[0].length).toBe(100_000);

    const longTagValue = 'x'.repeat(100_000);
    const parsedTag = parseSearchQuery(`tag:${longTagValue}`);
    expect(parsedTag.tags).toEqual([longTagValue]);

    const manyTokens = Array.from({ length: 20_000 }, (_, i) => `tag:t${i}`).join(' ');
    const parsedMany = parseSearchQuery(manyTokens);
    expect(parsedMany.tags).toHaveLength(20_000);
  });
});
