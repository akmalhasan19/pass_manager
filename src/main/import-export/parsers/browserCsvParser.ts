import { nanoid } from 'nanoid';
import {
  createImportPayload,
  createImportItem,
  makeImportPayload,
  ImportFormatError,
  type Importer,
} from '../importer';
import { parseCsvRecords } from '../plainTextFormats';
import { MAX_FIELD_LENGTHS } from '../../../shared/constants';
import type { ImportFormat, ImportPayload } from '../../../shared/types';

function normalizeHeader(raw: string): string {
  return raw
    .replace(/^\uFEFF/, '')
    .toLowerCase()
    .trim();
}

function truncate(value: string, maxLength: number): string {
  return value.length > maxLength ? value.slice(0, maxLength) : value;
}

/**
 * Derives a readable title from a URL: clean hostname without `www.`,
 * Android package name for `android://` URLs, or `'Untitled'` as fallback.
 */
export function extractTitleFromUrl(rawUrl: string): string {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) {
    return 'Untitled';
  }
  if (/^android:\/\//i.test(trimmed)) {
    const packageName = trimmed
      .replace(/^android:\/\//i, '')
      .split(/[/?#]/)[0]
      ?.trim();
    return packageName || 'Untitled';
  }
  try {
    const parsed = new URL(trimmed);
    const hostname = parsed.hostname.replace(/^www\./i, '').trim();
    return hostname || 'Untitled';
  } catch {
    return 'Untitled';
  }
}

/**
 * Parses Firefox's PRTime timestamps (microseconds since epoch) into
 * milliseconds. Also accepts milliseconds and seconds for robustness.
 */
export function parseEpochMs(raw: string | undefined | null): number | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  const trimmed = String(raw).trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value <= 0) {
    return null;
  }
  if (value > 1e14) {
    return Math.floor(value / 1000);
  }
  if (value > 1e11) {
    return Math.floor(value);
  }
  if (value > 1e8) {
    return Math.floor(value * 1000);
  }
  return null;
}

function buildColumnMap(headers: string[]): Map<string, number> {
  const map = new Map<string, number>();
  headers.forEach((header, index) => {
    const normalized = normalizeHeader(header);
    if (normalized && !map.has(normalized)) {
      map.set(normalized, index);
    }
  });
  return map;
}

function requireColumns(
  columnMap: Map<string, number>,
  required: string[],
  formatLabel: string,
): void {
  const missing = required.filter((col) => !columnMap.has(col));
  if (missing.length > 0) {
    throw new ImportFormatError(
      `Missing required columns in ${formatLabel} CSV header: ${missing.join(', ')}.`,
      { missingColumns: missing, foundColumns: Array.from(columnMap.keys()) },
    );
  }
}

function readField(fields: string[], columnMap: Map<string, number>, name: string): string {
  const index = columnMap.get(normalizeHeader(name));
  if (index === undefined || index >= fields.length) {
    return '';
  }
  return (fields[index] ?? '').trim();
}

/**
 * Chrome / Edge / Brave / Opera / Vivaldi CSV importer.
 * Header: `name,url,username,password,note` (`note` is optional).
 */
export class ChromeCsvImporter implements Importer {
  readonly format: ImportFormat = 'chrome-csv';

  parse(content: string): ImportPayload {
    if (!content || content.trim().length === 0) {
      throw new ImportFormatError('File is empty. Please select a valid Chrome CSV file.');
    }

    const records = parseCsvRecords(content);
    if (records.length < 2) {
      throw new ImportFormatError('CSV file must have a header row and at least one data row.');
    }

    const columnMap = buildColumnMap(records[0]);
    requireColumns(columnMap, ['url', 'username', 'password'], 'Chrome');

    const payload = createImportPayload();

    for (let i = 1; i < records.length; i++) {
      const fields = records[i];
      if (fields.length === 0 || fields.every((f) => f.trim() === '')) {
        continue;
      }

      const rawName = readField(fields, columnMap, 'name');
      const rawUrl = readField(fields, columnMap, 'url');
      const username = readField(fields, columnMap, 'username');
      const password = readField(fields, columnMap, 'password');
      const note = readField(fields, columnMap, 'note');

      if (!rawName && !rawUrl && !username && !password) {
        continue;
      }

      const isAndroid = /^android:\/\//i.test(rawUrl);
      const title = truncate(
        rawName || extractTitleFromUrl(rawUrl) || 'Untitled',
        MAX_FIELD_LENGTHS.ITEM_TITLE,
      );

      payload.items.push(
        createImportItem({
          id: nanoid(),
          title,
          username: truncate(username, MAX_FIELD_LENGTHS.USERNAME),
          password: truncate(password, MAX_FIELD_LENGTHS.PASSWORD),
          url: isAndroid ? '' : truncate(rawUrl, MAX_FIELD_LENGTHS.URL),
          notes: note ? truncate(note, MAX_FIELD_LENGTHS.NOTES) : null,
          emoji: null,
          coverImage: null,
          isFavorite: false,
          sortOrder: i,
          tagIds: [],
        }),
      );
    }

    if (payload.items.length === 0) {
      throw new ImportFormatError('No valid items found in the Chrome CSV file after parsing.');
    }

    return makeImportPayload(payload);
  }
}

/**
 * Mozilla Firefox CSV importer.
 * Header: `url,username,password,httpRealm,formActionOrigin,guid,timeCreated,timeLastUsed,timePasswordChanged`.
 * Firefox exports have no `title` column; the title is derived from the URL.
 */
export class FirefoxCsvImporter implements Importer {
  readonly format: ImportFormat = 'firefox-csv';

  parse(content: string): ImportPayload {
    if (!content || content.trim().length === 0) {
      throw new ImportFormatError('File is empty. Please select a valid Firefox CSV file.');
    }

    const records = parseCsvRecords(content);
    if (records.length < 2) {
      throw new ImportFormatError('CSV file must have a header row and at least one data row.');
    }

    const columnMap = buildColumnMap(records[0]);
    requireColumns(columnMap, ['url', 'username', 'password'], 'Firefox');

    const payload = createImportPayload();

    for (let i = 1; i < records.length; i++) {
      const fields = records[i];
      if (fields.length === 0 || fields.every((f) => f.trim() === '')) {
        continue;
      }

      const rawUrl = readField(fields, columnMap, 'url');
      const username = readField(fields, columnMap, 'username');
      const password = readField(fields, columnMap, 'password');
      const httpRealm = readField(fields, columnMap, 'httpRealm');

      // Skip Firefox internal account entries.
      if (rawUrl.toLowerCase().startsWith('chrome://firefoxaccounts')) {
        continue;
      }

      if (!rawUrl && !username && !password) {
        continue;
      }

      const derivedTitle = extractTitleFromUrl(rawUrl);
      const title = truncate(
        derivedTitle !== 'Untitled' ? derivedTitle : httpRealm || 'Untitled',
        MAX_FIELD_LENGTHS.ITEM_TITLE,
      );
      const createdAt = parseEpochMs(readField(fields, columnMap, 'timeCreated'));
      const passwordUpdatedAt = parseEpochMs(readField(fields, columnMap, 'timePasswordChanged'));

      payload.items.push(
        createImportItem({
          id: nanoid(),
          title,
          username: truncate(username, MAX_FIELD_LENGTHS.USERNAME),
          password: truncate(password, MAX_FIELD_LENGTHS.PASSWORD),
          url: truncate(rawUrl, MAX_FIELD_LENGTHS.URL),
          notes: null,
          emoji: null,
          coverImage: null,
          isFavorite: false,
          sortOrder: i,
          tagIds: [],
          ...(createdAt !== null ? { createdAt } : {}),
          passwordUpdatedAt,
        }),
      );
    }

    if (payload.items.length === 0) {
      throw new ImportFormatError('No valid items found in the Firefox CSV file after parsing.');
    }

    return makeImportPayload(payload);
  }
}

export function createChromeCsvImporter(): Importer {
  return new ChromeCsvImporter();
}

export function createFirefoxCsvImporter(): Importer {
  return new FirefoxCsvImporter();
}
