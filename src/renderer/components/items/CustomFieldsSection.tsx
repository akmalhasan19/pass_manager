import React, { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CustomFieldDecrypted,
  CustomFieldInput,
  CustomFieldType,
} from '../../../shared/types';
import { CUSTOM_FIELD_LIMITS } from '../../../shared/constants';
import { useSecureClipboard } from '../../hooks/useSecureClipboard';
import { useTranslation } from '../../i18n/useTranslation';
import {
  CUSTOM_FIELD_PRESETS,
  buildPresetCustomFields,
  getCustomFieldPreset,
} from '../../utils/customFieldPresets';

export interface CustomFieldsSectionProps {
  itemId: string;
  fields: CustomFieldDecrypted[];
  isEditMode: boolean;
  /** Emits the full field list on every edit; the parent debounces saving. */
  onChange: (fields: CustomFieldInput[]) => void;
}

const FIELD_TYPES: readonly CustomFieldType[] = ['text', 'hidden', 'url', 'date'];

const MASKED_VALUE = '\u2022'.repeat(12);

function toDraft(fields: CustomFieldDecrypted[]): CustomFieldInput[] {
  return fields.map((field) => ({
    ...(field.id ? { id: field.id } : {}),
    label: field.label,
    fieldType: field.fieldType,
    value: field.value,
    sortOrder: field.sortOrder,
  }));
}

function draftSignature(
  fields: ReadonlyArray<
    Pick<CustomFieldInput, 'id' | 'label' | 'fieldType' | 'value' | 'sortOrder'>
  >,
): string {
  return JSON.stringify(
    fields.map((field) => [
      field.id ?? '',
      field.label,
      field.fieldType,
      field.value,
      field.sortOrder ?? 0,
    ]),
  );
}

function rowKey(field: CustomFieldInput, index: number): string {
  return field.id ?? `new-${index}`;
}

function isSafeHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value.trim());
}

/**
 * Notion-like custom properties for an item.
 *
 * SECURITY: Decrypted values live only in local component state (never in
 * a Zustand store). The draft is cleared when the item changes or the
 * component unmounts. In view mode, `hidden` fields are masked by default
 * and copies go through the secure clipboard with auto-clear.
 */
export default function CustomFieldsSection({
  itemId,
  fields,
  isEditMode,
  onChange,
}: CustomFieldsSectionProps): React.ReactElement | null {
  const [draft, setDraft] = useState<CustomFieldInput[]>(() => toDraft(fields));
  const [visibleKeys, setVisibleKeys] = useState<Set<string>>(new Set());
  const lastEmittedRef = useRef<string>(draftSignature(toDraft(fields)));
  const currentItemIdRef = useRef(itemId);

  const { copySecure } = useSecureClipboard();
  const { t } = useTranslation();

  // Sync external changes (initial load, item switch, post-save refresh
  // with server-assigned ids) without clobbering in-progress typing: a
  // props update that echoes our own emitted draft is ignored.
  useEffect(() => {
    const incoming = toDraft(fields);
    if (currentItemIdRef.current !== itemId) {
      currentItemIdRef.current = itemId;
      lastEmittedRef.current = draftSignature(incoming);
      setDraft(incoming);
      setVisibleKeys(new Set());
      return;
    }
    if (draftSignature(incoming) !== lastEmittedRef.current) {
      lastEmittedRef.current = draftSignature(incoming);
      setDraft(incoming);
    }
  }, [fields, itemId]);

  // SECURITY: Clear decrypted plaintext from state when the item changes
  // or the component unmounts.
  useEffect(() => {
    return () => {
      setDraft([]);
      setVisibleKeys(new Set());
    };
  }, [itemId]);

  const emitDraft = useCallback(
    (next: CustomFieldInput[]) => {
      setDraft(next);
      lastEmittedRef.current = draftSignature(next);
      onChange(next);
    },
    [onChange],
  );

  const updateRow = useCallback(
    (index: number, patch: Partial<CustomFieldInput>) => {
      emitDraft(draft.map((field, i) => (i === index ? { ...field, ...patch } : field)));
    },
    [draft, emitDraft],
  );

  const addField = useCallback(() => {
    if (draft.length >= CUSTOM_FIELD_LIMITS.MAX_FIELDS_PER_ITEM) return;
    emitDraft([...draft, { label: '', fieldType: 'text', value: '', sortOrder: draft.length }]);
  }, [draft, emitDraft]);

  const deleteRow = useCallback(
    (index: number) => {
      emitDraft(
        draft.filter((_, i) => i !== index).map((field, i) => ({ ...field, sortOrder: i })),
      );
    },
    [draft, emitDraft],
  );

  const moveRow = useCallback(
    (index: number, direction: -1 | 1) => {
      const target = index + direction;
      if (target < 0 || target >= draft.length) return;
      const next = [...draft];
      const [moved] = next.splice(index, 1);
      next.splice(target, 0, moved);
      emitDraft(next.map((field, i) => ({ ...field, sortOrder: i })));
    },
    [draft, emitDraft],
  );

  const applyPreset = useCallback(
    (presetId: string) => {
      const preset = getCustomFieldPreset(presetId);
      if (!preset) return;
      const room = CUSTOM_FIELD_LIMITS.MAX_FIELDS_PER_ITEM - draft.length;
      if (room <= 0) return;
      const appended = buildPresetCustomFields(preset, draft.length).slice(0, room);
      emitDraft([...draft, ...appended]);
    },
    [draft, emitDraft],
  );

  const toggleVisible = useCallback((key: string) => {
    setVisibleKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  }, []);

  const renderCopyButton = (field: CustomFieldDecrypted | CustomFieldInput) => (
    <button
      type="button"
      className="hover:text-primary p-1 text-surface-500 transition-colors dark:text-surface-400"
      onClick={() => {
        void copySecure(
          field.value,
          field.fieldType === 'hidden' ? 'password' : field.fieldType === 'url' ? 'url' : 'other',
        );
        void window.electron?.items?.recordUsage?.(itemId);
      }}
      aria-label={t('passwordHistory.copy')}
    >
      <svg
        xmlns="http://www.w3.org/2000/svg"
        className="h-4 w-4"
        fill="none"
        viewBox="0 0 24 24"
        stroke="currentColor"
        strokeWidth={2}
      >
        <path
          strokeLinecap="round"
          strokeLinejoin="round"
          d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"
        />
      </svg>
    </button>
  );

  if (!isEditMode && fields.length === 0) {
    return null;
  }

  const inputClassName =
    'rounded-lg border border-surface-200 bg-white px-3 py-2 text-sm text-surface-800 placeholder:text-surface-400 focus:border-primary focus:outline-none dark:border-surface-700 dark:bg-surface-800 dark:text-surface-200';

  return (
    <div className="mb-8">
      <label className="mb-3 block text-xs font-bold uppercase tracking-wider text-surface-400">
        {t('item.customFields')}
      </label>

      {!isEditMode ? (
        <div className="space-y-2">
          {fields.map((field, index) => {
            const key = rowKey(field, index);
            const isVisible = visibleKeys.has(key);
            const isHidden = field.fieldType === 'hidden';
            return (
              <div
                key={key}
                className="flex items-center gap-3 rounded-lg border border-surface-200/60 bg-surface-50 px-3 py-2 dark:border-surface-700 dark:bg-surface-800/50"
              >
                <span className="w-32 shrink-0 truncate text-xs font-medium text-surface-500 dark:text-surface-400">
                  {field.label}
                </span>
                {isHidden ? (
                  <>
                    <span className="min-w-0 flex-1 truncate font-mono text-sm tracking-widest text-surface-800 dark:text-surface-200">
                      {isVisible ? field.value : MASKED_VALUE}
                    </span>
                    <button
                      type="button"
                      className="text-primary text-xs font-medium hover:underline"
                      onClick={() => toggleVisible(key)}
                    >
                      {isVisible ? t('customFields.hide') : t('customFields.show')}
                    </button>
                  </>
                ) : field.fieldType === 'url' && isSafeHttpUrl(field.value) ? (
                  <a
                    href={field.value.trim()}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-primary min-w-0 flex-1 truncate text-sm hover:underline"
                  >
                    {field.value}
                  </a>
                ) : (
                  <span className="min-w-0 flex-1 break-all text-sm text-surface-800 dark:text-surface-200">
                    {field.value}
                  </span>
                )}
                {renderCopyButton(field)}
              </div>
            );
          })}
        </div>
      ) : (
        <>
          <div className="space-y-2">
            {draft.map((field, index) => {
              const key = rowKey(field, index);
              const isVisible = visibleKeys.has(key);
              const isHidden = field.fieldType === 'hidden';
              return (
                <div
                  key={key}
                  className="flex flex-wrap items-center gap-2 rounded-lg border border-surface-200/60 bg-surface-50 px-3 py-2 dark:border-surface-700 dark:bg-surface-800/50"
                >
                  <input
                    type="text"
                    className={`${inputClassName} w-36 shrink-0`}
                    value={field.label}
                    placeholder={t('customFields.labelPlaceholder')}
                    maxLength={CUSTOM_FIELD_LIMITS.MAX_LABEL_LENGTH}
                    onChange={(e) => updateRow(index, { label: e.target.value })}
                    aria-label={t('customFields.label')}
                  />
                  <select
                    className={`${inputClassName} w-28 shrink-0`}
                    value={field.fieldType}
                    onChange={(e) =>
                      updateRow(index, { fieldType: e.target.value as CustomFieldType })
                    }
                    aria-label={t('customFields.type')}
                  >
                    {FIELD_TYPES.map((type) => (
                      <option key={type} value={type}>
                        {t(`customFields.type.${type}`)}
                      </option>
                    ))}
                  </select>
                  <input
                    type={isHidden && !isVisible ? 'password' : 'text'}
                    className={`${inputClassName} min-w-0 flex-1`}
                    value={field.value}
                    placeholder={t('customFields.valuePlaceholder')}
                    maxLength={CUSTOM_FIELD_LIMITS.MAX_VALUE_LENGTH}
                    onChange={(e) => updateRow(index, { value: e.target.value })}
                    aria-label={t('customFields.value')}
                  />
                  {isHidden && (
                    <button
                      type="button"
                      className="text-primary text-xs font-medium hover:underline"
                      onClick={() => toggleVisible(key)}
                    >
                      {isVisible ? t('customFields.hide') : t('customFields.show')}
                    </button>
                  )}
                  <button
                    type="button"
                    className="p-1 text-surface-500 transition-colors hover:text-surface-700 disabled:opacity-30 dark:text-surface-400 dark:hover:text-surface-200"
                    onClick={() => moveRow(index, -1)}
                    disabled={index === 0}
                    aria-label={t('customFields.moveUp')}
                  >
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      className="h-4 w-4"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                      strokeWidth={2}
                    >
                      <path strokeLinecap="round" strokeLinejoin="round" d="M5 15l7-7 7 7" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    className="p-1 text-surface-500 transition-colors hover:text-surface-700 disabled:opacity-30 dark:text-surface-400 dark:hover:text-surface-200"
                    onClick={() => moveRow(index, 1)}
                    disabled={index === draft.length - 1}
                    aria-label={t('customFields.moveDown')}
                  >
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      className="h-4 w-4"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                      strokeWidth={2}
                    >
                      <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    className="p-1 text-danger-500 transition-opacity hover:opacity-70"
                    onClick={() => deleteRow(index)}
                    aria-label={t('customFields.deleteField')}
                  >
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      className="h-4 w-4"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                      strokeWidth={2}
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"
                      />
                    </svg>
                  </button>
                </div>
              );
            })}
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="text-primary hover:border-primary flex items-center gap-1 rounded-full border border-dashed border-surface-300 px-3 py-1 text-xs text-surface-600 transition-colors dark:border-surface-600 dark:text-surface-300"
              onClick={addField}
              disabled={draft.length >= CUSTOM_FIELD_LIMITS.MAX_FIELDS_PER_ITEM}
            >
              <svg
                xmlns="http://www.w3.org/2000/svg"
                className="h-3.5 w-3.5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
              </svg>
              {t('customFields.addField')}
            </button>
            <select
              className={`${inputClassName} w-auto text-xs`}
              value=""
              onChange={(e) => {
                if (e.target.value) applyPreset(e.target.value);
              }}
              aria-label={t('customFields.insertTemplate')}
            >
              <option value="">{t('customFields.insertTemplate')}</option>
              {CUSTOM_FIELD_PRESETS.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {t(preset.nameKey)}
                </option>
              ))}
            </select>
          </div>
          <p className="mt-2 text-xs text-surface-500 dark:text-surface-400">
            {t('customFields.extensionUrlHint')}
          </p>
        </>
      )}
    </div>
  );
}
