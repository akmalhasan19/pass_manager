import type { ImportPayload, ImportItem, ImportFolder, ImportTag } from '../../shared/types';

const HTML_TAG_RE = /<[^>]*>/g;

const DANGEROUS_URL_SCHEMES = /^(javascript|data|vbscript)\s*:/i;

// eslint-disable-next-line no-control-regex -- Intentionally matches ASCII control characters for input sanitization
const CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

export function sanitizeString(value: string): string {
  if (!value || typeof value !== 'string') return value;
  let sanitized = value.replace(CONTROL_CHARS_RE, '');
  sanitized = sanitized.replace(HTML_TAG_RE, '');
  return sanitized;
}

export function sanitizeUrl(value: string): string {
  if (!value || typeof value !== 'string') return value;
  let sanitized = value.replace(CONTROL_CHARS_RE, '');
  sanitized = sanitized.trim();
  if (DANGEROUS_URL_SCHEMES.test(sanitized)) {
    return '';
  }
  return sanitized;
}

export function sanitizeItem(item: ImportItem): ImportItem {
  const sanitized: ImportItem = {
    ...item,
    title: sanitizeString(item.title),
    username: sanitizeString(item.username),
    password: item.password,
    url: sanitizeUrl(item.url),
    notes: item.notes ? sanitizeString(item.notes) : null,
    emoji: item.emoji ? sanitizeString(item.emoji) : null,
  };
  // Labels are plaintext metadata and must be sanitized; values stay
  // untouched like passwords (they may legitimately contain secrets).
  if (item.customFields) {
    sanitized.customFields = item.customFields.map((field) => ({
      ...field,
      label: sanitizeString(field.label),
    }));
  }
  return sanitized;
}

export function sanitizeFolder(folder: ImportFolder): ImportFolder {
  return {
    ...folder,
    name: sanitizeString(folder.name),
    emoji: folder.emoji ? sanitizeString(folder.emoji) : null,
  };
}

export function sanitizeTag(tag: ImportTag): ImportTag {
  return {
    ...tag,
    name: sanitizeString(tag.name),
  };
}

export function sanitizePayload(payload: ImportPayload): ImportPayload {
  return {
    folders: payload.folders.map(sanitizeFolder),
    items: payload.items.map(sanitizeItem),
    tags: payload.tags.map(sanitizeTag),
    attachments: payload.attachments,
  };
}
