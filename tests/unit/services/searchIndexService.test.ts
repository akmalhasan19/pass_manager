import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { SEARCH_INDEX_LIMITS } from '../../../src/shared/constants';
import {
  buildSearchIndex,
  clearSearchIndex,
  extractPlaintextFromNotes,
  getSearchIndexSize,
  matchSnippet,
  querySearchIndex,
  removeIndexedItem,
  upsertIndexedItem,
} from '../../../src/main/services/searchIndexService';
import {
  closeDatabase,
  getDatabase,
  initializeSqlJs,
  openDatabaseForVault,
} from '../../../src/main/database/connection';
import { migrateVaultDatabase } from '../../../src/main/database/migrations';
import { createVaultMetadata } from '../../../src/main/file-system/storageManager';
import { invalidateRegistryCache } from '../../../src/main/file-system/vaultRegistry';
import { FolderRepository } from '../../../src/main/database/repositories/FolderRepository';
import { ItemRepository } from '../../../src/main/database/repositories/ItemRepository';
import { CustomFieldRepository } from '../../../src/main/database/repositories/CustomFieldRepository';
import { TagRepository } from '../../../src/main/database/repositories/TagRepository';
import { encryptString } from '../../../src/main/crypto/encryption';
import { secureClear } from '../../../src/shared/secureMemory';
import type { Folder } from '../../../src/shared/types';

const testDataDir = join(process.cwd(), 'test-data', 'search-index-service');

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => {
      if (name !== 'userData') {
        throw new Error(`Unexpected Electron path request: ${name}`);
      }
      return testDataDir;
    },
    getAppPath: () => process.cwd(),
  },
}));

const dek = Buffer.alloc(32, 42);

const folderRepo = new FolderRepository();
const itemRepo = new ItemRepository();
const customFieldRepo = new CustomFieldRepository();
const tagRepo = new TagRepository();

let folder: Folder;

function resetTestData(): void {
  try {
    closeDatabase();
  } catch {
    // Ignore close errors during cleanup
  }
  clearSearchIndex();
  invalidateRegistryCache();
  if (existsSync(testDataDir)) {
    rmSync(testDataDir, { recursive: true, force: true });
  }
  mkdirSync(testDataDir, { recursive: true });
}

function enc(value: string): ArrayBuffer {
  return encryptString(value, dek) as unknown as ArrayBuffer;
}

/** Seeds the canonical secret-bearing item used by the security tests. */
function seedSecretItem(): { itemId: string } {
  const notesJson = JSON.stringify({
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [{ type: 'text', text: 'Deploy checklist token umbrella' }],
      },
    ],
  });
  const passwordEncrypted = enc('Sup3rSecretValue!');
  const notesEncrypted = enc(notesJson);
  const otpSecretEncrypted = enc('JBSWY3DPEHPK3PXP');
  const item = itemRepo.create(folder.id, {
    title: 'GitHub Production',
    username: 'dev@acme.com',
    passwordEncrypted,
    url: 'https://github.com/acme',
    notesEncrypted,
    otpSecretEncrypted,
  });
  secureClear(passwordEncrypted as unknown as Buffer);
  secureClear(notesEncrypted as unknown as Buffer);
  secureClear(otpSecretEncrypted as unknown as Buffer);

  const hostValue = enc('db01.internal');
  const hiddenValue = enc('hidden-token-xyz');
  try {
    customFieldRepo.replaceForItem(item.id, [
      { label: 'Host', fieldType: 'text', valueEncrypted: hostValue, sortOrder: 0 },
      { label: 'API Secret', fieldType: 'hidden', valueEncrypted: hiddenValue, sortOrder: 1 },
    ]);
  } finally {
    secureClear(hostValue as unknown as Buffer);
    secureClear(hiddenValue as unknown as Buffer);
  }

  const tag = tagRepo.create('work');
  tagRepo.attachToItem(item.id, tag.id);

  return { itemId: item.id };
}

describe('searchIndexService', () => {
  beforeAll(async () => {
    await initializeSqlJs();
  });

  beforeEach(() => {
    resetTestData();
    const vault = createVaultMetadata({ name: 'Search Test Vault' });
    migrateVaultDatabase(vault.id, dek);
    openDatabaseForVault(vault.id, dek);
    folder = folderRepo.create(null, 'Main');
  });

  afterAll(() => {
    try {
      closeDatabase();
    } catch {
      // Ignore cleanup errors
    }
    clearSearchIndex();
  });

  describe('extractPlaintextFromNotes', () => {
    it('extracts text from TipTap ProseMirror JSON', () => {
      const raw = JSON.stringify({
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'Hello ' },
              { type: 'text', text: 'umbrella world', marks: [{ type: 'bold' }] },
            ],
          },
          {
            type: 'paragraph',
            content: [{ type: 'text', text: 'Second paragraph' }],
          },
        ],
      });
      const extracted = extractPlaintextFromNotes(raw);
      expect(extracted).toBe('Hello umbrella world Second paragraph');
    });

    it('strips HTML tags and decodes basic entities', () => {
      const extracted = extractPlaintextFromNotes(
        '<p>Hello <strong>World</strong> &amp; friends&nbsp;now</p>',
      );
      expect(extracted).toBe('Hello World & friends now');
    });

    it('caps output at MAX_NOTE_INDEX_CHARS', () => {
      const extracted = extractPlaintextFromNotes('a'.repeat(60_000));
      expect(extracted.length).toBe(SEARCH_INDEX_LIMITS.MAX_NOTE_INDEX_CHARS);
    });

    it('returns empty string for empty input', () => {
      expect(extractPlaintextFromNotes('')).toBe('');
      expect(extractPlaintextFromNotes('   ')).toBe('');
    });
  });

  describe('matchSnippet', () => {
    it('returns ±40 char context around the first matching token', () => {
      const text = `${'x'.repeat(100)} umbrella ${'y'.repeat(100)}`;
      const snippet = matchSnippet(text, ['umbrella']);
      expect(snippet).toContain('umbrella');
      expect(snippet.startsWith('...')).toBe(true);
      expect(snippet.endsWith('...')).toBe(true);
      expect(snippet.length).toBeLessThanOrEqual(SEARCH_INDEX_LIMITS.MAX_SNIPPET_LENGTH);
    });

    it('returns empty string when no token matches', () => {
      expect(matchSnippet('hello world', ['absent'])).toBe('');
    });
  });

  describe('strict secret exclusion (mandatory security tests)', () => {
    it('never finds items by password value', async () => {
      seedSecretItem();
      await buildSearchIndex(dek);

      expect(querySearchIndex('Sup3rSecretValue!')).toEqual([]);
      expect(querySearchIndex('Sup3rSecret')).toEqual([]);
    });

    it('never finds items by OTP secret value', async () => {
      seedSecretItem();
      await buildSearchIndex(dek);

      expect(querySearchIndex('JBSWY3DPEHPK3PXP')).toEqual([]);
    });

    it('never finds items by hidden custom field value, but finds by its label', async () => {
      const { itemId } = seedSecretItem();
      await buildSearchIndex(dek);

      expect(querySearchIndex('hidden-token-xyz')).toEqual([]);

      const byLabel = querySearchIndex('API Secret');
      expect(byLabel).toHaveLength(1);
      expect(byLabel[0].id).toBe(itemId);
      expect(byLabel[0].matchedIn).toBe('customField');
      expect(byLabel[0].matchedFieldLabel).toBe('API Secret');
      expect(byLabel[0].matchSnippet).not.toContain('hidden-token-xyz');
    });

    it('indexes nothing after clearSearchIndex (lock wipe)', async () => {
      seedSecretItem();
      await buildSearchIndex(dek);
      expect(getSearchIndexSize()).toBeGreaterThan(0);

      clearSearchIndex();

      expect(getSearchIndexSize()).toBe(0);
      expect(querySearchIndex('umbrella')).toEqual([]);
      expect(querySearchIndex('GitHub')).toEqual([]);
    });
  });

  describe('deep search matching', () => {
    it('finds items by notes content with a notes snippet', async () => {
      const { itemId } = seedSecretItem();
      await buildSearchIndex(dek);

      const results = querySearchIndex('umbrella');
      expect(results).toHaveLength(1);
      expect(results[0].id).toBe(itemId);
      expect(results[0].matchedIn).toBe('notes');
      expect(results[0].matchSnippet).toContain('umbrella');
    });

    it('finds items by non-hidden custom field value with label', async () => {
      const { itemId } = seedSecretItem();
      await buildSearchIndex(dek);

      const results = querySearchIndex('db01.internal');
      expect(results).toHaveLength(1);
      expect(results[0].id).toBe(itemId);
      expect(results[0].matchedIn).toBe('customField');
      expect(results[0].matchedFieldLabel).toBe('Host');
      expect(results[0].matchSnippet).toContain('db01.internal');
    });

    it('finds items by tag name', async () => {
      const { itemId } = seedSecretItem();
      await buildSearchIndex(dek);

      const results = querySearchIndex('work');
      expect(results).toHaveLength(1);
      expect(results[0].id).toBe(itemId);
      expect(results[0].matchedIn).toBe('tag');
      expect(results[0].matchSnippet).toBe('#work');
    });

    it('requires every token to match (multi-token AND semantics)', async () => {
      seedSecretItem();
      await buildSearchIndex(dek);

      expect(querySearchIndex('github umbrella')).toHaveLength(1);
      expect(querySearchIndex('github absenttoken')).toEqual([]);
    });

    it('ranks title matches above notes-only matches', async () => {
      const byTitle = itemRepo.create(folder.id, {
        title: 'Alpha Service',
        notesEncrypted: enc('beta stuff'),
      });
      const byNotes = itemRepo.create(folder.id, {
        title: 'Other Service',
        notesEncrypted: enc('alpha mentioned in notes'),
      });
      await buildSearchIndex(dek);

      const results = querySearchIndex('alpha');
      expect(results.map((r) => r.id)).toEqual([byTitle.id, byNotes.id]);
      expect(results[0].matchedIn).toBe('title');
      expect(results[1].matchedIn).toBe('notes');
    });

    it('honors includeNotes / includeCustomFields options', async () => {
      seedSecretItem();
      await buildSearchIndex(dek);

      expect(querySearchIndex('umbrella', { includeNotes: false })).toEqual([]);
      expect(querySearchIndex('db01.internal', { includeCustomFields: false })).toEqual([]);
      // Title matching is unaffected by either toggle.
      expect(querySearchIndex('github', { includeNotes: false })).toHaveLength(1);
    });
  });

  describe('incremental sync', () => {
    it('upsert adds new items and remove drops them', async () => {
      await buildSearchIndex(dek);
      expect(querySearchIndex('zebra')).toEqual([]);

      const item = itemRepo.create(folder.id, {
        title: 'Zebra Crossing',
        notesEncrypted: enc('stripes'),
      });
      upsertIndexedItem(item.id, dek);
      expect(querySearchIndex('zebra')).toHaveLength(1);

      removeIndexedItem(item.id);
      expect(querySearchIndex('zebra')).toEqual([]);
    });

    it('upsert of a deleted item removes its index entry', async () => {
      const item = itemRepo.create(folder.id, { title: 'Ephemeral' });
      await buildSearchIndex(dek);
      expect(querySearchIndex('ephemeral')).toHaveLength(1);

      itemRepo.delete(item.id);
      upsertIndexedItem(item.id, dek);
      expect(querySearchIndex('ephemeral')).toEqual([]);
    });
  });

  describe('chunked build for large vaults', () => {
    it('indexes more than 2000 items (setImmediate chunking path)', async () => {
      const db = getDatabase();
      const now = Date.now();
      const total = 2005;
      db.run('BEGIN TRANSACTION');
      try {
        for (let i = 0; i < total; i++) {
          db.run(
            `INSERT INTO items (id, folder_id, title, username, password_encrypted, password_updated_at, url, notes_encrypted, emoji, cover_image, created_at, updated_at, sort_order, otp_secret, otp_period, otp_digits, otp_algorithm)
             VALUES (?, ?, ?, '', NULL, NULL, '', NULL, NULL, NULL, ?, ?, ?, NULL, 30, 6, 'SHA1')`,
            [`bulk-${i}`, folder.id, `Bulk ${i}`, now, now, i],
          );
        }
        db.run('COMMIT');
      } catch (error) {
        db.run('ROLLBACK');
        throw error;
      }

      await buildSearchIndex(dek);

      expect(getSearchIndexSize()).toBe(total);
      const results = querySearchIndex('bulk 1999');
      expect(results).toHaveLength(1);
      expect(results[0].title).toBe('Bulk 1999');
    }, 60_000);
  });

  describe('masked secret note exclusion (v0.16.0)', () => {
    it('omits <span data-secret="true"> text while keeping surrounding public text', () => {
      const extracted = extractPlaintextFromNotes(
        '<p>Public intro <span data-secret="true" class="notion-secret-span">hunter2-masked</span> public outro</p>',
      );
      expect(extracted).toBe('Public intro public outro');
      expect(extracted).not.toContain('hunter2-masked');
    });

    it('peels nested secret spans inside-out without leaking tail text', () => {
      const extracted = extractPlaintextFromNotes(
        '<p>Before <span data-secret="true">outer-a <span data-secret="true">inner-b</span> outer-tail</span> After</p>',
      );
      expect(extracted).toBe('Before After');
    });

    it('ignores non-secret spans in ProseMirror JSON but strips secret-marked text nodes', () => {
      const raw = JSON.stringify({
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'Visible public ' },
              {
                type: 'text',
                text: 'top-secret-masked',
                marks: [{ type: 'secret' }],
              },
              { type: 'text', text: 'visible tail' },
            ],
          },
        ],
      });
      const extracted = extractPlaintextFromNotes(raw);
      expect(extracted).toContain('Visible public');
      expect(extracted).toContain('visible tail');
      expect(extracted).not.toContain('top-secret-masked');
    });

    it('never returns items by querying masked note text, but still finds public note text', async () => {
      const secretToken = 'zzsecretxyz';
      const notesEncrypted = enc(
        `<p>Quarterly checklist <span data-secret="true">${secretToken}</span> onboarding</p>`,
      );
      const item = itemRepo.create(folder.id, {
        title: 'Vault Notes Item',
        notesEncrypted,
      });
      secureClear(notesEncrypted as unknown as Buffer);

      await buildSearchIndex(dek);

      expect(querySearchIndex(secretToken)).toEqual([]);
      const publicResults = querySearchIndex('onboarding');
      expect(publicResults).toHaveLength(1);
      expect(publicResults[0].id).toBe(item.id);
      expect(publicResults[0].matchSnippet).not.toContain(secretToken);
    });
  });
});
