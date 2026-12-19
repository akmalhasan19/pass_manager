import { describe, it, expect, beforeEach } from 'vitest';
import {
  addNeverSaveDomain,
  clearNeverSaveDomains,
  getNeverSaveDomains,
  NEVER_SAVE_DOMAINS_KEY,
  normalizeDomainForBlocklist,
  removeNeverSaveDomain,
} from '../src/shared/neverSaveDomains';

/**
 * Fase 2 / Task 2.5 — shared neverSaveDomains blocklist helper.
 */

let storage: Record<string, unknown> = {};

beforeEach(() => {
  storage = {};
  (globalThis as unknown as { chrome: unknown }).chrome = {
    storage: {
      local: {
        get: async (key: string) => ({ [key]: storage[key] }),
        set: async (values: Record<string, unknown>) => {
          Object.assign(storage, values);
        },
      },
    },
  };
});

describe('normalizeDomainForBlocklist', () => {
  it('lowercases, trims, strips www and trailing dots', () => {
    expect(normalizeDomainForBlocklist('  WWW.Example.COM. ')).toBe('example.com');
  });

  it('accepts full URLs and extracts the hostname', () => {
    expect(normalizeDomainForBlocklist('https://www.Bank.com/login?x=1')).toBe('bank.com');
  });

  it('returns an empty string for invalid or empty input', () => {
    expect(normalizeDomainForBlocklist('')).toBe('');
    expect(normalizeDomainForBlocklist('   ')).toBe('');
    expect(normalizeDomainForBlocklist('http://[bad')).toBe('');
  });
});

describe('neverSaveDomains storage operations', () => {
  it('returns an empty list when nothing is stored', async () => {
    expect(await getNeverSaveDomains()).toEqual([]);
  });

  it('adds domains normalized, deduplicated, and sorted', async () => {
    await addNeverSaveDomain('www.Zeta.com');
    await addNeverSaveDomain('alpha.com');
    await addNeverSaveDomain('ALPHA.COM');
    await addNeverSaveDomain('https://beta.com/path');

    expect(await getNeverSaveDomains()).toEqual(['alpha.com', 'beta.com', 'zeta.com']);
    expect(storage[NEVER_SAVE_DOMAINS_KEY]).toEqual(['alpha.com', 'beta.com', 'zeta.com']);
  });

  it('removes a normalized domain without touching others', async () => {
    await addNeverSaveDomain('a.com');
    await addNeverSaveDomain('b.com');

    const remaining = await removeNeverSaveDomain('WWW.B.com');
    expect(remaining).toEqual(['a.com']);
    expect(await getNeverSaveDomains()).toEqual(['a.com']);
  });

  it('clears all domains', async () => {
    await addNeverSaveDomain('a.com');
    await addNeverSaveDomain('b.com');

    await clearNeverSaveDomains();
    expect(await getNeverSaveDomains()).toEqual([]);
  });

  it('normalizes legacy storage entries on read', async () => {
    storage[NEVER_SAVE_DOMAINS_KEY] = ['WWW.B.com', 'a.com', 'b.com.', null, 42];
    expect(await getNeverSaveDomains()).toEqual(['a.com', 'b.com']);
  });
});
