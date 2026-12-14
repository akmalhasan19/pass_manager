import type { CustomFieldInput, CustomFieldType } from '../../shared/types';

export type CustomFieldPresetId = 'api-key' | 'card' | 'recovery-codes' | 'server-db';

export interface CustomFieldPresetFieldTemplate {
  label: string;
  fieldType: CustomFieldType;
}

export interface CustomFieldPreset {
  id: CustomFieldPresetId;
  /** i18n key for the preset display name, e.g. `customFields.template.apiKey`. */
  nameKey: string;
  fields: CustomFieldPresetFieldTemplate[];
}

/**
 * Lightweight Notion-like templates. Inserting a preset appends its fields
 * (with empty values) to the item's custom fields; labels are stored as
 * user-editable metadata in the encrypted custom-fields table.
 */
export const CUSTOM_FIELD_PRESETS: readonly CustomFieldPreset[] = [
  {
    id: 'api-key',
    nameKey: 'customFields.template.apiKey',
    fields: [
      { label: 'Environment', fieldType: 'text' },
      { label: 'Client ID', fieldType: 'text' },
      { label: 'API Secret', fieldType: 'hidden' },
      { label: 'Endpoint URL', fieldType: 'url' },
    ],
  },
  {
    id: 'card',
    nameKey: 'customFields.template.card',
    fields: [
      { label: 'Cardholder Name', fieldType: 'text' },
      { label: 'Card Number', fieldType: 'hidden' },
      { label: 'Expiry Date', fieldType: 'text' },
      { label: 'CVV / PIN', fieldType: 'hidden' },
    ],
  },
  {
    id: 'recovery-codes',
    nameKey: 'customFields.template.recoveryCodes',
    fields: [
      { label: 'Backup Codes', fieldType: 'hidden' },
      { label: 'Recovery Email', fieldType: 'text' },
    ],
  },
  {
    id: 'server-db',
    nameKey: 'customFields.template.serverDb',
    fields: [
      { label: 'Host', fieldType: 'text' },
      { label: 'Port', fieldType: 'text' },
      { label: 'Database Name', fieldType: 'text' },
      { label: 'Connection String', fieldType: 'hidden' },
    ],
  },
] as const;

export function getCustomFieldPreset(id: string): CustomFieldPreset | undefined {
  return CUSTOM_FIELD_PRESETS.find((preset) => preset.id === id);
}

/**
 * Builds editable custom-field inputs for a preset, continuing the sort
 * order after `existingCount` so inserted fields append at the end.
 */
export function buildPresetCustomFields(
  preset: CustomFieldPreset,
  existingCount: number,
): CustomFieldInput[] {
  return preset.fields.map((field, index) => ({
    label: field.label,
    fieldType: field.fieldType,
    value: '',
    sortOrder: existingCount + index,
  }));
}
