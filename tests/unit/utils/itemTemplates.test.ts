import { describe, it, expect } from 'vitest';
import {
  ITEM_TEMPLATES,
  getItemTemplate,
  getCustomFieldPreset,
  buildPresetCustomFields,
} from '../../../src/renderer/utils/customFieldPresets';

describe('ITEM_TEMPLATES (Fase 3 Task 3.3)', () => {
  it('contains all six templates in order', () => {
    expect(ITEM_TEMPLATES.map((t) => t.id)).toEqual([
      'login',
      'api-key',
      'card',
      'recovery-codes',
      'server-db',
      'secure-note',
    ]);
  });

  it('each template has a name key, default title key and emoji', () => {
    for (const template of ITEM_TEMPLATES) {
      expect(template.nameKey.length).toBeGreaterThan(0);
      expect(template.defaultTitleKey.length).toBeGreaterThan(0);
      expect(template.emoji.length).toBeGreaterThan(0);
    }
  });

  it('maps preset-backed templates to CUSTOM_FIELD_PRESETS', () => {
    const expected: Record<string, string[]> = {
      'api-key': ['Environment', 'Client ID', 'API Secret', 'Endpoint URL', 'Expiry Date'],
      card: ['Cardholder Name', 'Card Number', 'Expiry Date', 'CVV / PIN'],
      'recovery-codes': ['Backup Codes', 'Recovery Email'],
      'server-db': ['Host', 'Port', 'Database Name', 'Connection String'],
    };

    for (const [templateId, labels] of Object.entries(expected)) {
      const template = getItemTemplate(templateId)!;
      expect(template).toBeDefined();
      expect(template.presetId).toBe(templateId);

      const preset = getCustomFieldPreset(template.presetId!)!;
      expect(preset).toBeDefined();
      expect(preset.fields.map((f) => f.label)).toEqual(labels);

      const built = buildPresetCustomFields(preset, 0);
      expect(built.map((f) => f.label)).toEqual(labels);
      expect(built.every((f) => f.value === '')).toBe(true);
      expect(built.map((f) => f.sortOrder)).toEqual(labels.map((_, i) => i));
    }
  });

  it('login and secure-note templates have no preset fields', () => {
    for (const id of ['login', 'secure-note']) {
      const template = getItemTemplate(id)!;
      expect(template).toBeDefined();
      expect(template.presetId).toBeUndefined();
    }
  });

  it('getItemTemplate returns undefined for unknown ids', () => {
    expect(getItemTemplate('does-not-exist')).toBeUndefined();
  });

  it('buildPresetCustomFields continues sort order after existing fields', () => {
    const preset = getCustomFieldPreset('api-key')!;
    const built = buildPresetCustomFields(preset, 5);
    expect(built.map((f) => f.sortOrder)).toEqual([5, 6, 7, 8, 9]);
  });

  it('card and api-key presets define Expiry Date as a date field (v0.9.0)', () => {
    const card = getCustomFieldPreset('card')!;
    const apiKey = getCustomFieldPreset('api-key')!;

    const cardExpiry = card.fields.find((f) => f.label === 'Expiry Date');
    const apiKeyExpiry = apiKey.fields.find((f) => f.label === 'Expiry Date');

    expect(cardExpiry).toEqual({ label: 'Expiry Date', fieldType: 'date' });
    expect(apiKeyExpiry).toEqual({ label: 'Expiry Date', fieldType: 'date' });

    // API Key keeps Expiry Date after Endpoint URL.
    const apiKeyLabels = apiKey.fields.map((f) => f.label);
    expect(apiKeyLabels.indexOf('Expiry Date')).toBe(apiKeyLabels.indexOf('Endpoint URL') + 1);
  });
});
