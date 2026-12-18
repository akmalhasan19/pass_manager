import { describe, it, expect } from 'vitest';
import en from '../../../src/renderer/i18n/locales/en.json';
import id from '../../../src/renderer/i18n/locales/id.json';

type TranslationMap = Record<string, string>;

const enMap = en as TranslationMap;
const idMap = id as TranslationMap;

function placeholders(template: string): string[] {
  return [...template.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
}

describe('i18n locale parity (en.json vs id.json)', () => {
  it('has identical translation keys in both locales', () => {
    const enKeys = Object.keys(enMap).sort();
    const idKeys = Object.keys(idMap).sort();
    expect(idKeys).toEqual(enKeys);
  });

  it('has no empty translation values', () => {
    for (const [key, value] of Object.entries(enMap)) {
      expect(typeof value, `en.${key}`).toBe('string');
      expect(value.trim().length, `en.${key}`).toBeGreaterThan(0);
    }
    for (const [key, value] of Object.entries(idMap)) {
      expect(typeof value, `id.${key}`).toBe('string');
      expect(value.trim().length, `id.${key}`).toBeGreaterThan(0);
    }
  });

  it('keeps the same {placeholder} parameters in both locales', () => {
    for (const key of Object.keys(enMap)) {
      expect(placeholders(idMap[key] ?? ''), `placeholders for ${key}`).toEqual(
        placeholders(enMap[key]),
      );
    }
  });
});
