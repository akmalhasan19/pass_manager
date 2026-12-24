/**
 * In-Memory Search Index Service (Deep Search for Notes & Custom Fields)
 *
 * Builds a plaintext index in RAM (main process only) right after unlock,
 * from decrypted item metadata, notes, non-hidden custom fields, and tags.
 * The index is the single richest search source for Cmd+K (`ITEM_SEARCH`)
 * and the Quick Picker.
 *
 * SECURITY (strict):
 * - Zero disk footprint: the index lives only in a `Map` in memory and is
 *   never written to SQLite, files, or localStorage.
 * - Secret exclusion: `password`, `otp_secret`, and `item_password_history`
 *   are NEVER read into the index (not even decrypted). Custom fields of
 *   type `'hidden'` contribute only their `label`; their values are not
 *   decrypted and never indexed.
 * - Deterministic wipe: `clearSearchIndex()` (called on lock) drops every
 *   reference so the plaintext can be garbage-collected immediately.
 * - No sensitive logging: only aggregate counts are logged — never notes
 *   plaintext, snippets, or key material.
 */

import { SEARCH_INDEX_LIMITS, USAGE_TRACKING_CONFIG } from '../../shared/constants';
import type {
  CustomFieldType,
  Folder,
  Item,
  ParsedSearchQuery,
  SearchHasFilter,
  SearchIsFilter,
  SearchMatchSource,
  SearchResultItem,
} from '../../shared/types';
import { parseSearchQuery } from '../../shared/searchQueryParser';
import { logger } from '../../shared/logger';
import { decryptString } from '../crypto/encryption';
import { getDatabase, isDatabaseOpen } from '../database/connection';
import { CustomFieldRepository } from '../database/repositories/CustomFieldRepository';
import { FolderRepository } from '../database/repositories/FolderRepository';
import { ItemRepository } from '../database/repositories/ItemRepository';
import { TagRepository } from '../database/repositories/TagRepository';

/** One indexed custom field. `searchableValue` is '' for hidden fields. */
export interface IndexedCustomField {
  label: string;
  /** Field type from item_custom_fields (url, text, hidden, date). */
  fieldType: CustomFieldType;
  /** Decrypted value — ONLY for non-hidden fields. Empty string for hidden. */
  searchableValue: string;
  /** True when the field is hidden (only its label is indexed). */
  isHidden: boolean;
  /** Precomputed lowercase label for fast query-time matching. */
  labelLower: string;
  /** Precomputed lowercase value for fast query-time matching. */
  valueLower: string;
}

/** In-memory search document for a single vault item. */
export interface IndexedItemDoc {
  id: string;
  folderId: string;
  title: string;
  username: string;
  url: string;
  emoji: string | null;
  isFavorite: boolean;
  /** Local usage tracking (v0.16.0): used only as a light ranking tie-breaker. */
  lastUsedAt: number | null;
  useCount: number;
  /** Item creation timestamp (used for `is:dormant` age calculation). */
  createdAt: number;
  /** Metadata-only presence flags (never read/decrypt secret values). */
  hasPassword: boolean;
  hasOtp: boolean;
  /** True when at least one file attachment belongs to this item. */
  hasAttachments: boolean;
  tags: string[];
  notesPlaintext: string;
  customFields: IndexedCustomField[];
  /** Non-secret URLs from custom fields with field_type = 'url'. */
  customUrls: string[];
  // Precomputed lowercase copies (built once at index time so query-time
  // matching over thousands of docs stays within the <20ms budget).
  titleLower: string;
  usernameLower: string;
  urlLower: string;
  tagsLower: string[];
  notesLower: string;
  /** Lowercase folder name / hierarchical path (e.g. `work/cloud/aws`). */
  folderNameLower: string;
  folderPathLower: string;
  customUrlsLower: string[];
}

export interface SearchQueryOptions {
  /** Include notes plaintext in matching. Defaults to true. */
  includeNotes?: boolean;
  /** Include custom fields (labels + non-hidden values). Defaults to true. */
  includeCustomFields?: boolean;
  /** Maximum number of results. Defaults to SEARCH_INDEX_LIMITS.MAX_RESULTS. */
  limit?: number;
}

/** Vaults larger than this are indexed in chunks via setImmediate. */
const CHUNKED_BUILD_THRESHOLD = 2000;
const BUILD_CHUNK_SIZE = 500;

/** Match weights per design §7.2 (title > username/url > tag > customField > notes). */
const SCORE = {
  titleExact: 100,
  titlePrefix: 80,
  titleContains: 60,
  usernameExact: 50,
  usernameContains: 40,
  urlExact: 50,
  urlContains: 40,
  tag: 45,
  customField: 35,
  notes: 25,
} as const;

const BLOCK_NODE_TYPES = new Set([
  'paragraph',
  'heading',
  'listItem',
  'blockquote',
  'codeBlock',
  'bulletList',
  'orderedList',
]);

const itemRepo = new ItemRepository();
const customFieldRepo = new CustomFieldRepository();
const tagRepo = new TagRepository();
const folderRepo = new FolderRepository();

/** The in-memory index. Plaintext lives only here, only while unlocked. */
const searchIndex = new Map<string, IndexedItemDoc>();

// ---------------------------------------------------------------------------
// Notes plaintext extraction (Sub-Task 5.1.1)
// ---------------------------------------------------------------------------

/** True when a ProseMirror text node carries the `secret` mark (v0.16.0). */
function hasSecretMark(node: Record<string, unknown>): boolean {
  const marks = node.marks;
  if (!Array.isArray(marks)) {
    return false;
  }
  return marks.some(
    (mark) =>
      mark !== null &&
      typeof mark === 'object' &&
      (mark as Record<string, unknown>).type === 'secret',
  );
}

function collectProseMirrorText(node: unknown, parts: string[]): void {
  if (!node || typeof node !== 'object') {
    return;
  }
  const record = node as Record<string, unknown>;
  if (record.type === 'text' && typeof record.text === 'string') {
    // SECURITY (v0.16.0 Fase 2): masked secret text must never be indexed.
    if (!hasSecretMark(record)) {
      parts.push(record.text);
    }
  }
  const content = record.content;
  if (Array.isArray(content)) {
    for (const child of content) {
      collectProseMirrorText(child, parts);
    }
  }
  if (typeof record.type === 'string' && BLOCK_NODE_TYPES.has(record.type)) {
    parts.push('\n');
  }
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_match, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_match, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * Extracts clean searchable text from a decrypted notes payload.
 *
 * Handles TipTap/ProseMirror JSON (`{type:'doc',content:[...]}`), HTML
 * markup (tags stripped, basic entities decoded), and plain text. The
 * result is whitespace-normalized and capped at
 * `SEARCH_INDEX_LIMITS.MAX_NOTE_INDEX_CHARS` characters.
 */
export function extractPlaintextFromNotes(rawNotes: string): string {
  if (!rawNotes || typeof rawNotes !== 'string') {
    return '';
  }

  const trimmed = rawNotes.trim();
  if (trimmed.length === 0) {
    return '';
  }

  let extracted = '';

  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object') {
        const parts: string[] = [];
        collectProseMirrorText(parsed, parts);
        extracted = parts.join('');
      }
    } catch {
      // Not valid JSON — fall through to HTML/plaintext handling.
    }
  }

  if (extracted.trim().length === 0) {
    // SECURITY (v0.16.0 Fase 2): remove masked secret spans BEFORE tag
    // stripping so their text never enters the index (or match snippets).
    // The tempered pattern only matches a secret span whose content holds
    // NO nested `<span`, i.e. the innermost secret span; looping until
    // convergence then peels nested secret spans from the inside out —
    // a naive non-greedy match would stop at the first inner `</span>`
    // and leak the outer span's remaining text (e.g. its tail).
    let withoutSecrets = trimmed;
    const secretSpanRe =
      /<span\b[^>]*\bdata-secret\s*=\s*["']?true["']?[^>]*>(?:(?!<span\b)[\s\S])*?<\/span\s*>/gi;
    let previous: string;
    do {
      previous = withoutSecrets;
      withoutSecrets = withoutSecrets.replace(secretSpanRe, ' ');
    } while (withoutSecrets !== previous);

    // HTML (or plain text): strip tags first, then decode entities so
    // encoded markup like &lt;div&gt; stays literal text.
    extracted = decodeHtmlEntities(withoutSecrets.replace(/<[^>]+>/g, ' '));
  }

  const normalized = extracted.replace(/\s+/g, ' ').trim();
  return normalized.slice(0, SEARCH_INDEX_LIMITS.MAX_NOTE_INDEX_CHARS);
}

// ---------------------------------------------------------------------------
// Index construction (Sub-Tasks 5.1.2 & 5.1.3)
// ---------------------------------------------------------------------------

interface IndexBuildContext {
  folderPaths: Map<string, { nameLower: string; pathLower: string }>;
  attachmentItemIds: Set<string>;
}

/** Builds the folder name/path map in one pass over the folder list (O(N)). */
function loadFolderPathMap(): Map<string, { nameLower: string; pathLower: string }> {
  const info = new Map<string, { nameLower: string; pathLower: string }>();
  try {
    const folders: Folder[] = folderRepo.getFlatList();
    const byId = new Map<string, Folder>();
    for (const folder of folders) {
      byId.set(folder.id, folder);
    }
    const pathCache = new Map<string, string>();
    const resolvePath = (folderId: string): string => {
      const cached = pathCache.get(folderId);
      if (cached !== undefined) return cached;
      const parts: string[] = [];
      const visited = new Set<string>();
      let currentId: string | null = folderId;
      while (currentId && !visited.has(currentId)) {
        visited.add(currentId);
        const cachedPrefix = pathCache.get(currentId);
        if (cachedPrefix !== undefined) {
          parts.unshift(cachedPrefix);
          break;
        }
        const folder = byId.get(currentId);
        if (!folder) break;
        parts.unshift(folder.name);
        currentId = folder.parentId;
      }
      const resolved = parts.join('/').toLowerCase();
      pathCache.set(folderId, resolved);
      return resolved;
    };
    for (const folder of folders) {
      info.set(folder.id, {
        nameLower: folder.name.toLowerCase(),
        pathLower: resolvePath(folder.id),
      });
    }
  } catch {
    // Folder metadata unavailable — operators degrade gracefully.
  }
  return info;
}

/** Loads item ids that have attachments in a single aggregate query (no N+1). */
function loadAttachmentItemIds(): Set<string> {
  const ids = new Set<string>();
  if (!isDatabaseOpen()) return ids;
  try {
    const db = getDatabase();
    const stmt = db.prepare('SELECT DISTINCT item_id FROM attachments WHERE item_id IS NOT NULL');
    try {
      while (stmt.step()) {
        const row = stmt.getAsObject() as { item_id?: unknown };
        if (typeof row.item_id === 'string' && row.item_id.length > 0) {
          ids.add(row.item_id);
        }
      }
    } finally {
      stmt.free();
    }
  } catch {
    // Attachments table unavailable — treat items as having no attachments.
  }
  return ids;
}

function loadIndexBuildContext(): IndexBuildContext {
  return {
    folderPaths: loadFolderPathMap(),
    attachmentItemIds: loadAttachmentItemIds(),
  };
}

/**
 * Builds the searchable document for one item.
 *
 * SECURITY: only metadata fields are copied. The password, OTP secret,
 * and password history are never touched. Hidden custom field values are
 * not even decrypted — only their labels are indexed.
 */
function buildIndexedDoc(item: Item, dek: Buffer, context: IndexBuildContext): IndexedItemDoc {
  let notesPlaintext = '';
  if (item.notesEncrypted) {
    try {
      const rawNotes = decryptString(Buffer.from(item.notesEncrypted), dek);
      notesPlaintext = extractPlaintextFromNotes(rawNotes);
    } catch {
      notesPlaintext = '';
    }
  }

  let tags: string[] = [];
  try {
    tags = tagRepo.getByItem(item.id).map((tag) => tag.name);
  } catch {
    tags = [];
  }

  const customFields: IndexedCustomField[] = [];
  const customUrls: string[] = [];
  try {
    for (const field of customFieldRepo.getByItemId(item.id)) {
      if (field.fieldType === 'hidden') {
        // Index the label only; never decrypt the hidden value.
        customFields.push({
          label: field.label,
          fieldType: field.fieldType,
          searchableValue: '',
          isHidden: true,
          labelLower: field.label.toLowerCase(),
          valueLower: '',
        });
        continue;
      }
      let value = '';
      try {
        value = decryptString(Buffer.from(field.valueEncrypted), dek);
      } catch {
        value = '';
      }
      if (field.fieldType === 'url' && isValidHttpUrl(value)) {
        customUrls.push(value.trim());
      }
      customFields.push({
        label: field.label,
        fieldType: field.fieldType,
        searchableValue: value,
        isHidden: false,
        labelLower: field.label.toLowerCase(),
        valueLower: value.toLowerCase(),
      });
    }
  } catch {
    // Custom fields unavailable — index the rest of the item as-is.
  }

  const title = item.title ?? '';
  const username = item.username ?? '';
  const url = item.url ?? '';
  const folderInfo = context.folderPaths.get(item.folderId);
  return {
    id: item.id,
    folderId: item.folderId,
    title,
    username,
    url,
    emoji: item.emoji ?? null,
    isFavorite: item.isFavorite,
    lastUsedAt: item.lastUsedAt ?? null,
    useCount: item.useCount ?? 0,
    createdAt: item.createdAt,
    hasPassword: Boolean(item.passwordEncrypted),
    hasOtp: Boolean(item.otpSecretEncrypted),
    hasAttachments: context.attachmentItemIds.has(item.id),
    tags,
    notesPlaintext,
    customFields,
    customUrls,
    titleLower: title.toLowerCase(),
    usernameLower: username.toLowerCase(),
    urlLower: url.toLowerCase(),
    tagsLower: tags.map((tag) => tag.toLowerCase()),
    notesLower: notesPlaintext.toLowerCase(),
    folderNameLower: folderInfo?.nameLower ?? '',
    folderPathLower: folderInfo?.pathLower ?? '',
    customUrlsLower: customUrls.map((customUrl) => customUrl.toLowerCase()),
  };
}

/**
 * (Re)builds the full in-memory search index from the open vault.
 *
 * For vaults with more than {@link CHUNKED_BUILD_THRESHOLD} items the work
 * is chunked via `setImmediate` so the UI stays responsive. Never throws
 * for individual item decryption failures — those items index without the
 * failing field. Logs only the aggregate item count.
 */
export async function buildSearchIndex(dek: Buffer): Promise<void> {
  clearSearchIndex();
  if (!isDatabaseOpen()) {
    return;
  }

  const items = itemRepo.getAll();
  const context = loadIndexBuildContext();
  const chunked = items.length > CHUNKED_BUILD_THRESHOLD;
  const step = chunked ? BUILD_CHUNK_SIZE : items.length;

  for (let start = 0; start < items.length; start += step) {
    const end = Math.min(start + step, items.length);
    for (let i = start; i < end; i++) {
      const doc = buildIndexedDoc(items[i], dek, context);
      searchIndex.set(doc.id, doc);
    }
    if (chunked && end < items.length) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  logger.info('Search index built', { itemCount: searchIndex.size });
}

/**
 * Inserts or refreshes one item in the index. No-op when the database is
 * closed; removes the entry when the item no longer exists.
 */
export function upsertIndexedItem(itemId: string, dek: Buffer): void {
  if (!isDatabaseOpen()) {
    return;
  }
  const item = itemRepo.getById(itemId);
  if (!item) {
    searchIndex.delete(itemId);
    return;
  }
  searchIndex.set(itemId, buildIndexedDoc(item, dek, loadIndexBuildContext()));
}

/** Updates the attachment presence flag of an indexed item (no rebuild). */
export function updateIndexedItemAttachments(itemId: string, hasAttachments: boolean): void {
  const doc = searchIndex.get(itemId);
  if (!doc) return;
  doc.hasAttachments = hasAttachments;
}

/** Refreshes folder name/path metadata across the index after rename/move. */
export function refreshIndexedFolderPaths(): void {
  if (searchIndex.size === 0) return;
  const folderPaths = loadFolderPathMap();
  for (const doc of searchIndex.values()) {
    const info = folderPaths.get(doc.folderId);
    doc.folderNameLower = info?.nameLower ?? '';
    doc.folderPathLower = info?.pathLower ?? '';
  }
}

/**
 * Updates usage counters of an indexed item in place (no rebuild, no decrypt).
 * No-op when the item is not indexed.
 */
export function updateIndexedItemUsage(
  itemId: string,
  lastUsedAt: number,
  incrementBy: number,
): void {
  const doc = searchIndex.get(itemId);
  if (!doc) return;
  doc.lastUsedAt = Math.max(doc.lastUsedAt ?? 0, lastUsedAt);
  doc.useCount += incrementBy;
}

/** Resets usage counters on every indexed item (after "Reset Usage History"). */
export function resetIndexedUsage(): void {
  for (const doc of searchIndex.values()) {
    doc.lastUsedAt = null;
    doc.useCount = 0;
  }
}

/** Light ranking tie-breaker (+0..+5 points) derived from local usage. */
function usageBoost(doc: IndexedItemDoc): number {
  if (!doc.lastUsedAt && doc.useCount <= 0) return 0;
  const recency = doc.lastUsedAt ? 2 : 0;
  const frequency = Math.min(3, Math.floor(Math.log2(doc.useCount + 1)));
  return Math.min(5, recency + frequency);
}

/** Removes one item from the index (e.g. after ITEM_DELETE). */
export function removeIndexedItem(itemId: string): void {
  searchIndex.delete(itemId);
}

/**
 * Returns the non-secret URL custom fields indexed for an item.
 * Only `field_type = 'url'` values are ever stored here; hidden, text, and
 * date field values are never returned. Returns [] when the item is not
 * indexed (locked or missing).
 */
export function getIndexedCustomUrls(itemId: string): string[] {
  const doc = searchIndex.get(itemId);
  if (!doc) return [];
  return [...doc.customUrls];
}

function isValidHttpUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Wipes the entire index. Called on lock so no decrypted notes/custom-field
 * plaintext survives in memory after the vault closes.
 */
export function clearSearchIndex(): void {
  searchIndex.clear();
}

/** Number of items currently indexed (0 when locked / not built). */
export function getSearchIndexSize(): number {
  return searchIndex.size;
}

/**
 * Reads the deep-search toggles from the open vault's settings table,
 * defaulting both to true (schema defaults) when missing or DB closed.
 */
export function readSearchSettingsFromDb(): {
  searchIncludeNotes: boolean;
  searchIncludeCustomFields: boolean;
} {
  const defaults = { searchIncludeNotes: true, searchIncludeCustomFields: true };
  if (!isDatabaseOpen()) {
    return defaults;
  }
  try {
    const db = getDatabase();
    const readSetting = (key: string): string | null => {
      const stmt = db.prepare('SELECT value FROM settings WHERE key = ?');
      try {
        stmt.bind([key]);
        if (!stmt.step()) return null;
        return (stmt.getAsObject() as { value: string }).value;
      } finally {
        stmt.free();
      }
    };
    const notes = readSetting('searchIncludeNotes');
    const customFields = readSetting('searchIncludeCustomFields');
    return {
      searchIncludeNotes: notes === null ? defaults.searchIncludeNotes : notes === 'true',
      searchIncludeCustomFields:
        customFields === null ? defaults.searchIncludeCustomFields : customFields === 'true',
    };
  } catch {
    return defaults;
  }
}

// ---------------------------------------------------------------------------
// Query & snippets (Sub-Task 5.1.4)
// ---------------------------------------------------------------------------

/**
 * Generates a short context snippet around the first matching token
 * (±40 characters), capped at `SEARCH_INDEX_LIMITS.MAX_SNIPPET_LENGTH`.
 * Returns '' when no token occurs in `text`.
 */
export function matchSnippet(text: string, tokens: string[]): string {
  if (!text || tokens.length === 0) {
    return '';
  }
  const lowerText = text.toLowerCase();
  let bestIndex = -1;
  let bestToken = '';
  for (const token of tokens) {
    const index = lowerText.indexOf(token);
    if (index !== -1 && (bestIndex === -1 || index < bestIndex)) {
      bestIndex = index;
      bestToken = token;
    }
  }
  if (bestIndex === -1) {
    return '';
  }

  const maxLength = SEARCH_INDEX_LIMITS.MAX_SNIPPET_LENGTH;
  // Reserve room for the two ellipsis markers (3 chars each).
  const budget = Math.max(0, maxLength - 6 - bestToken.length);
  const radius = Math.min(40, Math.floor(budget / 2));
  const start = Math.max(0, bestIndex - radius);
  const end = Math.min(text.length, bestIndex + bestToken.length + radius);
  const prefix = start > 0 ? '...' : '';
  const suffix = end < text.length ? '...' : '';
  return `${prefix}${text.slice(start, end)}${suffix}`;
}

interface TokenFieldMatch {
  source: SearchMatchSource;
  score: number;
  fieldLabel?: string;
  tagName?: string;
  customField?: { label: string; value: string; matchedValue: boolean };
  notesToken?: string;
}

/** Builds the display snippet for a primary match (final results only). */
function buildPrimarySnippet(doc: IndexedItemDoc, primary: TokenFieldMatch): string {
  switch (primary.source) {
    case 'title':
      return doc.username || doc.url || '';
    case 'username':
      return doc.username;
    case 'url':
      return doc.url;
    case 'tag':
      return `#${primary.tagName ?? ''}`;
    case 'customField':
      if (primary.customField) {
        return primary.customField.matchedValue && primary.customField.value
          ? `${primary.customField.label}: ${primary.customField.value}`
          : primary.customField.label;
      }
      return primary.fieldLabel ?? '';
    case 'notes':
      return primary.notesToken ? matchSnippet(doc.notesPlaintext, [primary.notesToken]) : '';
    default:
      return '';
  }
}

function scoreFieldValue(
  value: string,
  token: string,
  exactScore: number,
  prefixScore: number,
  containsScore: number,
): number {
  if (value === token) return exactScore;
  if (value.startsWith(token)) return prefixScore;
  if (value.includes(token)) return containsScore;
  return 0;
}

/**
 * Scores one token against every searchable field of a doc and returns the
 * best match (highest weight), or null when the token matches nothing.
 * Matches against precomputed lowercase fields; snippet text is built
 * later, only for the results that survive ranking (hot-path cheap).
 */
function bestTokenMatch(
  doc: IndexedItemDoc,
  token: string,
  options: Required<SearchQueryOptions>,
): TokenFieldMatch | null {
  let best: TokenFieldMatch | null = null;
  const consider = (candidate: TokenFieldMatch): void => {
    if (candidate.score > 0 && (!best || candidate.score > best.score)) {
      best = candidate;
    }
  };

  const titleScore = scoreFieldValue(
    doc.titleLower,
    token,
    SCORE.titleExact,
    SCORE.titlePrefix,
    SCORE.titleContains,
  );
  if (titleScore > 0) {
    consider({ source: 'title', score: titleScore });
  }

  const usernameScore = scoreFieldValue(
    doc.usernameLower,
    token,
    SCORE.usernameExact,
    SCORE.usernameContains,
    SCORE.usernameContains,
  );
  if (usernameScore > 0) {
    consider({ source: 'username', score: usernameScore });
  }

  const urlScore = scoreFieldValue(
    doc.urlLower,
    token,
    SCORE.urlExact,
    SCORE.urlContains,
    SCORE.urlContains,
  );
  if (urlScore > 0) {
    consider({ source: 'url', score: urlScore });
  }

  for (let i = 0; i < doc.tagsLower.length; i++) {
    if (doc.tagsLower[i].includes(token)) {
      consider({ source: 'tag', score: SCORE.tag, tagName: doc.tags[i] });
      break;
    }
  }

  // Fields below are progressively cheaper-weight: once a stronger field
  // already matched, weaker fields cannot raise this token's score or
  // become the primary match, so scanning them is wasted work.
  if (options.includeCustomFields && (!best || best.score < SCORE.customField)) {
    for (const field of doc.customFields) {
      const matchedLabel = field.labelLower.includes(token);
      const matchedValue = !field.isHidden && field.valueLower.includes(token);
      if (matchedLabel || matchedValue) {
        consider({
          source: 'customField',
          score: SCORE.customField,
          fieldLabel: field.label,
          customField: {
            label: field.label,
            value: field.searchableValue,
            matchedValue,
          },
        });
        break;
      }
    }
  }

  if (
    options.includeNotes &&
    (!best || best.score < SCORE.notes) &&
    doc.notesLower.includes(token)
  ) {
    consider({ source: 'notes', score: SCORE.notes, notesToken: token });
  }

  return best;
}

function buildBreadcrumb(
  folderId: string,
  folderMap: Map<string, { name: string; parentId: string | null }>,
): string {
  const parts: string[] = [];
  let currentId: string | null = folderId;
  while (currentId) {
    const folder = folderMap.get(currentId);
    if (!folder) break;
    parts.unshift(folder.name);
    currentId = folder.parentId;
  }
  return parts.length > 0 ? parts.join(' > ') : 'Home';
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Reads `dormantAccountDays` from settings (clamped), falling back to the default. */
function readDormantAccountDays(): number {
  if (!isDatabaseOpen()) return USAGE_TRACKING_CONFIG.DEFAULT_DORMANT_DAYS;
  try {
    const db = getDatabase();
    const stmt = db.prepare('SELECT value FROM settings WHERE key = ?');
    try {
      stmt.bind(['dormantAccountDays']);
      if (!stmt.step()) return USAGE_TRACKING_CONFIG.DEFAULT_DORMANT_DAYS;
      const row = stmt.getAsObject() as { value?: unknown };
      const raw = typeof row.value === 'string' ? row.value : '';
      const parsed = Number.parseInt(raw, 10);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        return USAGE_TRACKING_CONFIG.DEFAULT_DORMANT_DAYS;
      }
      return Math.min(
        USAGE_TRACKING_CONFIG.MAX_DORMANT_DAYS,
        Math.max(USAGE_TRACKING_CONFIG.MIN_DORMANT_DAYS, parsed),
      );
    } finally {
      stmt.free();
    }
  } catch {
    return USAGE_TRACKING_CONFIG.DEFAULT_DORMANT_DAYS;
  }
}

interface PreparedOperatorFilter {
  tags: string[];
  excludeTags: string[];
  folders: string[];
  excludeFolders: string[];
  urls: string[];
  excludeUrls: string[];
  has: SearchHasFilter[];
  excludeHas: SearchHasFilter[];
  is: SearchIsFilter[];
  excludeIs: SearchIsFilter[];
  nowMs: number;
  dormantThresholdMs: number;
}

function prepareOperatorFilter(parsed: ParsedSearchQuery): PreparedOperatorFilter {
  const needsDormant = parsed.is.includes('dormant') || parsed.excludeIs.includes('dormant');
  return {
    tags: parsed.tags.map((value) => value.toLowerCase()),
    excludeTags: parsed.excludeTags.map((value) => value.toLowerCase()),
    folders: parsed.folders.map((value) => value.toLowerCase()),
    excludeFolders: parsed.excludeFolders.map((value) => value.toLowerCase()),
    urls: parsed.urls.map((value) => value.toLowerCase()),
    excludeUrls: parsed.excludeUrls.map((value) => value.toLowerCase()),
    has: parsed.has,
    excludeHas: parsed.excludeHas,
    is: parsed.is,
    excludeIs: parsed.excludeIs,
    nowMs: Date.now(),
    dormantThresholdMs: needsDormant ? readDormantAccountDays() * DAY_MS : 0,
  };
}

/** True only when EVERY term matches at least one haystack (AND semantics). */
function matchesAllTerms(haystacksLower: string[], termsLower: string[]): boolean {
  for (const term of termsLower) {
    let hit = false;
    for (const haystack of haystacksLower) {
      if (haystack.includes(term)) {
        hit = true;
        break;
      }
    }
    if (!hit) return false;
  }
  return true;
}

/** True when ANY term matches ANY haystack (used for negation filters). */
function matchesAnyTerm(haystacksLower: string[], termsLower: string[]): boolean {
  for (const term of termsLower) {
    for (const haystack of haystacksLower) {
      if (haystack.includes(term)) return true;
    }
  }
  return false;
}

function isDormantDoc(doc: IndexedItemDoc, filter: PreparedOperatorFilter): boolean {
  if (!doc.hasPassword && !doc.hasOtp) return false;
  const reference = doc.lastUsedAt ?? doc.createdAt;
  return filter.nowMs - reference > filter.dormantThresholdMs;
}

function hasFilterMatches(doc: IndexedItemDoc, filter: SearchHasFilter): boolean {
  switch (filter) {
    case '2fa':
      return doc.hasOtp;
    case 'notes':
      return doc.notesPlaintext.length > 0;
    case 'attachments':
      return doc.hasAttachments;
    case 'fields':
      return doc.customFields.length > 0;
    case 'password':
      return doc.hasPassword;
  }
}

/**
 * Deterministic AND pre-filter over non-secret indexed metadata only.
 * Operators never inspect password/OTP secrets, hidden field values,
 * `/secret` notes, or revision payloads.
 */
function passesOperatorFilters(doc: IndexedItemDoc, filter: PreparedOperatorFilter): boolean {
  if (filter.tags.length > 0 && !matchesAllTerms(doc.tagsLower, filter.tags)) return false;
  if (filter.excludeTags.length > 0 && matchesAnyTerm(doc.tagsLower, filter.excludeTags)) {
    return false;
  }

  const folderHaystacks = [doc.folderNameLower, doc.folderPathLower];
  if (filter.folders.length > 0 && !matchesAllTerms(folderHaystacks, filter.folders)) return false;
  if (filter.excludeFolders.length > 0 && matchesAnyTerm(folderHaystacks, filter.excludeFolders)) {
    return false;
  }

  const urlHaystacks = [doc.urlLower, ...doc.customUrlsLower];
  if (filter.urls.length > 0 && !matchesAllTerms(urlHaystacks, filter.urls)) return false;
  if (filter.excludeUrls.length > 0 && matchesAnyTerm(urlHaystacks, filter.excludeUrls)) {
    return false;
  }

  for (const hasFilter of filter.has) {
    if (!hasFilterMatches(doc, hasFilter)) return false;
  }
  for (const hasFilter of filter.excludeHas) {
    if (hasFilterMatches(doc, hasFilter)) return false;
  }

  for (const isFilter of filter.is) {
    const matched = isFilter === 'dormant' ? isDormantDoc(doc, filter) : doc.isFavorite;
    if (!matched) return false;
  }
  for (const isFilter of filter.excludeIs) {
    const matched = isFilter === 'dormant' ? isDormantDoc(doc, filter) : doc.isFavorite;
    if (matched) return false;
  }

  return true;
}

/**
 * Queries the in-memory index with multi-token matching: an item matches
 * only when EVERY token hits at least one searchable field. Results are
 * scored by field weight (title > username/url > tag > customField >
 * notes) and carry `matchedIn`/`matchedFieldLabel`/`matchSnippet` per the
 * strongest contributing field.
 *
 * Structured operators (`tag:`, `in:`, `has:`, `is:`, `url:` plus `-`
 * negation) are pre-filtered with AND semantics. Operator-only queries are
 * ranked by favorite, usage, then title.
 *
 * Returns [] for empty queries or when the index is empty (locked).
 */
export function querySearchIndex(
  query: string,
  options: SearchQueryOptions = {},
): SearchResultItem[] {
  const resolved: Required<SearchQueryOptions> = {
    includeNotes: options.includeNotes ?? true,
    includeCustomFields: options.includeCustomFields ?? true,
    limit: options.limit ?? SEARCH_INDEX_LIMITS.MAX_RESULTS,
  };

  const parsed = parseSearchQuery(typeof query === 'string' ? query : '');
  const tokens = parsed.freeTextTokens
    .map((token) => token.toLowerCase())
    .filter((token) => token.length > 0);
  const operatorOnly = parsed.hasOperators && tokens.length === 0;
  if ((tokens.length === 0 && !operatorOnly) || searchIndex.size === 0) {
    return [];
  }

  const folderMap = new Map<string, { name: string; parentId: string | null }>();
  try {
    for (const folder of folderRepo.getFlatList()) {
      folderMap.set(folder.id, { name: folder.name, parentId: folder.parentId });
    }
  } catch {
    // Breadcrumbs degrade to 'Home' when folder data is unavailable.
  }

  const operatorFilter = parsed.hasOperators ? prepareOperatorFilter(parsed) : null;

  interface ScoredResult {
    doc: IndexedItemDoc;
    primary: TokenFieldMatch | null;
    score: number;
  }
  const scored: ScoredResult[] = [];

  for (const doc of searchIndex.values()) {
    if (operatorFilter && !passesOperatorFilters(doc, operatorFilter)) {
      continue;
    }

    let totalScore = 0;
    let primary: TokenFieldMatch | null = null;
    let allTokensMatched = true;

    for (const token of tokens) {
      const match = bestTokenMatch(doc, token, resolved);
      if (!match) {
        allTokensMatched = false;
        break;
      }
      totalScore += match.score;
      if (!primary || match.score > primary.score) {
        primary = match;
      }
    }

    if (!allTokensMatched) {
      continue;
    }

    if (operatorOnly) {
      scored.push({ doc, primary: null, score: 0 });
    } else if (primary) {
      const isFavoriteBoost = doc.isFavorite ? 5 : 0;
      scored.push({ doc, primary, score: totalScore + isFavoriteBoost + usageBoost(doc) });
    }
  }

  scored.sort((a, b) => {
    if (operatorOnly) {
      if (a.doc.isFavorite !== b.doc.isFavorite) return a.doc.isFavorite ? -1 : 1;
      const usageDiff = usageBoost(b.doc) - usageBoost(a.doc);
      if (usageDiff !== 0) return usageDiff;
      return a.doc.title.localeCompare(b.doc.title);
    }
    if (b.score !== a.score) return b.score - a.score;
    return a.doc.title.localeCompare(b.doc.title);
  });

  // Snippets/breadcrumbs are materialized only for the surviving results.
  return scored.slice(0, resolved.limit).map((entry): SearchResultItem => {
    const result: SearchResultItem = {
      type: 'item',
      id: entry.doc.id,
      title: entry.doc.title,
      subtitle: entry.doc.username || entry.doc.url || 'No details',
      emoji: entry.doc.emoji,
      breadcrumb: buildBreadcrumb(entry.doc.folderId, folderMap),
      matchSnippet: entry.primary ? buildPrimarySnippet(entry.doc, entry.primary) : '',
      hasPassword: entry.doc.hasPassword,
      hasOtp: entry.doc.hasOtp,
      username: entry.doc.username || undefined,
    };
    if (entry.primary) {
      result.matchedIn = entry.primary.source;
      result.matchedFieldLabel = entry.primary.fieldLabel;
    }
    return result;
  });
}
