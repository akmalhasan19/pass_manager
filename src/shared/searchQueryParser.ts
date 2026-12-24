import { SEARCH_OPERATOR_KEYS } from './constants';
import type { ParsedSearchQuery, SearchHasFilter, SearchIsFilter } from './types';

export type SearchOperatorKey = (typeof SEARCH_OPERATOR_KEYS)[number];

const HAS_FILTERS: readonly SearchHasFilter[] = [
  '2fa',
  'notes',
  'attachments',
  'fields',
  'password',
];
const IS_FILTERS: readonly SearchIsFilter[] = ['fav', 'favorite', 'dormant'];

export interface SearchQueryTokenInfo {
  /** Raw slice of the query, including any surrounding quotes. */
  raw: string;
  /** Start offset (inclusive) in the raw query. */
  start: number;
  /** End offset (exclusive) in the raw query. */
  end: number;
}

export interface ParsedOperatorToken {
  key: SearchOperatorKey;
  value: string;
  negated: boolean;
}

function isWhitespaceCode(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0c;
}

function isOperatorKey(key: string): key is SearchOperatorKey {
  for (const candidate of SEARCH_OPERATOR_KEYS) {
    if (candidate === key) return true;
  }
  return false;
}

/**
 * Scan tokens linearly (O(N), zero regex). Whitespace splits tokens unless it is
 * inside a `"..."` or `'...'` quote. Quotes are kept in the token's raw text.
 * An unterminated quote consumes until the end of the input.
 */
export function scanSearchQueryTokens(raw: string): SearchQueryTokenInfo[] {
  const tokens: SearchQueryTokenInfo[] = [];
  const length = raw.length;
  let index = 0;

  while (index < length) {
    while (index < length && isWhitespaceCode(raw.charCodeAt(index))) index++;
    if (index >= length) break;

    const start = index;
    let quote: string | null = null;

    while (index < length) {
      const ch = raw[index];
      if (quote !== null) {
        if (ch === quote) quote = null;
        index++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        index++;
        continue;
      }
      if (isWhitespaceCode(raw.charCodeAt(index))) break;
      index++;
    }

    tokens.push({ raw: raw.slice(start, index), start, end: index });
  }

  return tokens;
}

/** Tokenize a query into raw tokens, preserving quotes. */
export function tokenizeSearchQuery(raw: string): string[] {
  return scanSearchQueryTokens(raw).map((token) => token.raw);
}

function unquoteValue(rawValue: string): string {
  if (rawValue.length >= 2) {
    const first = rawValue[0];
    const last = rawValue[rawValue.length - 1];
    if ((first === '"' || first === "'") && first === last) {
      return rawValue.slice(1, -1);
    }
  }
  // Malformed / in-progress quotes: drop the dangling quote so the value stays usable.
  if (rawValue.startsWith('"') || rawValue.startsWith("'")) {
    return rawValue.slice(1);
  }
  if (rawValue.endsWith('"') || rawValue.endsWith("'")) {
    return rawValue.slice(0, -1);
  }
  return rawValue;
}

function parseOperatorToken(rawToken: string): ParsedOperatorToken | null {
  let body = rawToken;
  let negated = false;

  if (body.startsWith('-') && body.length > 1) {
    negated = true;
    body = body.slice(1);
  }

  const colonIndex = body.indexOf(':');
  if (colonIndex <= 0) return null;

  const keyRaw = body.slice(0, colonIndex);
  const keyLower = keyRaw.toLowerCase();
  if (!isOperatorKey(keyLower)) return null;

  const value = unquoteValue(body.slice(colonIndex + 1));
  if (value.trim().length === 0) return null;

  if (keyLower === 'has') {
    const normalized = value.toLowerCase() as SearchHasFilter;
    if (!HAS_FILTERS.includes(normalized)) return null;
    return { key: 'has', value: normalized, negated };
  }

  if (keyLower === 'is') {
    const normalized = value.toLowerCase() as SearchIsFilter;
    if (!IS_FILTERS.includes(normalized)) return null;
    return { key: 'is', value: normalized, negated };
  }

  return { key: keyLower, value, negated };
}

/**
 * Parse a raw search query into structured operators + free-text tokens.
 * Unknown operators (`foo:bar`), URLs (`https://...`), host:port tokens, and
 * invalid operator values (`has:unknown`) fall back to free-text tokens.
 */
export function parseSearchQuery(raw: string): ParsedSearchQuery {
  const result: ParsedSearchQuery = {
    raw,
    freeTextTokens: [],
    tags: [],
    excludeTags: [],
    folders: [],
    excludeFolders: [],
    urls: [],
    excludeUrls: [],
    has: [],
    excludeHas: [],
    is: [],
    excludeIs: [],
    hasOperators: false,
  };

  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return result;
  }

  const tokens = scanSearchQueryTokens(raw);
  for (const token of tokens) {
    const operator = parseOperatorToken(token.raw);
    if (!operator) {
      const freeText = unquoteValue(token.raw);
      if (freeText.length > 0) result.freeTextTokens.push(freeText);
      continue;
    }

    result.hasOperators = true;
    switch (operator.key) {
      case 'tag':
        (operator.negated ? result.excludeTags : result.tags).push(operator.value);
        break;
      case 'in':
        (operator.negated ? result.excludeFolders : result.folders).push(operator.value);
        break;
      case 'url':
        (operator.negated ? result.excludeUrls : result.urls).push(operator.value);
        break;
      case 'has': {
        const filter = operator.value as SearchHasFilter;
        (operator.negated ? result.excludeHas : result.has).push(filter);
        break;
      }
      case 'is': {
        const filter = operator.value as SearchIsFilter;
        (operator.negated ? result.excludeIs : result.is).push(filter);
        break;
      }
    }
  }

  return result;
}

/**
 * Format an operator token from its parts, quoting the value when it contains
 * whitespace so `in:"Work Apps"` round-trips through `parseSearchQuery`.
 */
export function formatOperatorToken(
  key: SearchOperatorKey,
  value: string,
  negated = false,
): string {
  let needsQuote = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (isWhitespaceCode(value.charCodeAt(i)) || ch === '"' || ch === "'") {
      needsQuote = true;
      break;
    }
  }
  const cleaned = needsQuote ? value.replace(/"/g, '') : value;
  const formattedValue = needsQuote ? `"${cleaned}"` : cleaned;
  return `${negated ? '-' : ''}${key}:${formattedValue}`;
}

/**
 * Remove the first operator occurrence matching `operatorToken` from the raw
 * query. Returns the query unchanged when the token is not present.
 */
export function removeOperatorFromQuery(raw: string, operatorToken: string): string {
  const target = operatorToken.trim();
  if (target.length === 0 || raw.trim().length === 0) return raw;

  const tokens = scanSearchQueryTokens(raw);
  let removed = false;
  const remaining: string[] = [];
  for (const token of tokens) {
    if (!removed && token.raw === target) {
      removed = true;
      continue;
    }
    remaining.push(token.raw);
  }
  if (!removed) return raw;
  return remaining.join(' ');
}

/**
 * Append an operator token to the raw query, skipping duplicates of the same
 * token. Keeps a single space separator between tokens.
 */
export function appendOperatorToQuery(raw: string, operatorToken: string): string {
  const token = operatorToken.trim();
  const base = raw.trim();
  if (token.length === 0) return base;
  if (base.length === 0) return token;

  for (const existing of scanSearchQueryTokens(base)) {
    if (existing.raw === token) return base;
  }
  return `${base} ${token}`;
}
