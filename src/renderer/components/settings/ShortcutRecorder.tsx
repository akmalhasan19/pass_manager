import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from '../../i18n/useTranslation';

export interface ShortcutSaveResult {
  valid: boolean;
  error?: string;
}

interface ShortcutRecorderProps {
  /** Current accelerator, shown when not recording. */
  value: string;
  /** Persist a newly recorded accelerator; resolves the validation result. */
  onSave: (accelerator: string) => Promise<ShortcutSaveResult>;
  disabled?: boolean;
}

/** Minimal keyboard-event shape needed to build an accelerator. */
export interface KeyboardShortcutEventLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta']);

function hasModifier(event: KeyboardShortcutEventLike): boolean {
  return event.ctrlKey || event.metaKey || event.altKey || event.shiftKey;
}

function normalizeKey(key: string): string {
  if (key === ' ') {
    return 'Space';
  }
  if (key.startsWith('Arrow')) {
    return key.slice('Arrow'.length);
  }
  if (key.length === 1) {
    return key.toUpperCase();
  }
  return key;
}

/**
 * Convert a keyboard event into an Electron accelerator string
 * (e.g. `Ctrl+Shift+P`, `Cmd+Alt+L`).
 *
 * Returns null for modifier-only presses and for a bare Escape (no
 * modifiers), which callers treat as "cancel recording".
 */
export function keyboardEventToAccelerator(event: KeyboardShortcutEventLike): string | null {
  if (MODIFIER_KEYS.has(event.key)) {
    return null;
  }
  if (event.key === 'Escape' && !hasModifier(event)) {
    return null;
  }

  const parts: string[] = [];
  if (event.metaKey) {
    parts.push('Cmd');
  }
  if (event.ctrlKey) {
    parts.push('Ctrl');
  }
  if (event.altKey) {
    parts.push('Alt');
  }
  if (event.shiftKey) {
    parts.push('Shift');
  }
  parts.push(normalizeKey(event.key));
  return parts.join('+');
}

/**
 * Controlled shortcut recorder: shows the current accelerator and, while
 * recording, captures the next modifier+key combination. Invalid or
 * conflicting combinations surface the error returned by `onSave` inline.
 */
export default function ShortcutRecorder({
  value,
  onSave,
  disabled = false,
}: ShortcutRecorderProps): React.ReactElement {
  const { t } = useTranslation();
  const [isRecording, setIsRecording] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!isRecording) {
      return;
    }

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (MODIFIER_KEYS.has(event.key)) {
        return;
      }
      event.preventDefault();

      if (event.key === 'Escape' && !hasModifier(event)) {
        setIsRecording(false);
        return;
      }

      if (!hasModifier(event)) {
        setError(t('settings.shortcuts.error.modifierRequired'));
        return;
      }

      const accelerator = keyboardEventToAccelerator(event);
      if (!accelerator) {
        return;
      }

      setIsRecording(false);
      setError('');
      setIsSaving(true);
      onSave(accelerator)
        .then((result) => {
          if (!result.valid) {
            setError(result.error ?? t('settings.shortcuts.error.updateFailed'));
          }
        })
        .catch(() => {
          setError(t('settings.shortcuts.error.updateFailed'));
        })
        .finally(() => {
          setIsSaving(false);
        });
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [isRecording, onSave, t]);

  const toggleRecording = useCallback(() => {
    setError('');
    setIsRecording((recording) => !recording);
  }, []);

  return (
    <div className="space-y-1">
      <div className="flex items-center gap-2">
        <kbd className="rounded border border-surface-300 bg-surface-100 px-2 py-1 font-mono text-xs text-surface-700 dark:border-surface-600 dark:bg-surface-800 dark:text-surface-200">
          {isRecording ? t('settings.shortcuts.recording') : value}
        </kbd>
        <button
          type="button"
          className="notion-button-ghost h-8 text-xs"
          disabled={disabled || isSaving}
          aria-pressed={isRecording}
          onClick={toggleRecording}
        >
          {t('settings.shortcuts.record')}
        </button>
      </div>
      {error && (
        <p className="text-xs text-danger-500" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
