import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import initSqlJs, { type Database as SqlJsDatabase } from 'sql.js';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FolderRepository } from '@main/database/repositories/FolderRepository';
import { ItemRepository } from '@main/database/repositories/ItemRepository';
import { TagRepository } from '@main/database/repositories/TagRepository';
import { PasswordHistoryRepository } from '@main/database/repositories/PasswordHistoryRepository';
import { CustomFieldRepository } from '@main/database/repositories/CustomFieldRepository';
import { FileAttachmentRepository } from '@main/database/repositories/FileAttachmentRepository';
import {
  decryptAES256GCM,
  decryptString,
  deserializeEncrypted,
  encryptString,
} from '@main/crypto/encryption';
import type { ImportPayload, DuplicateResolutionMap } from '@shared/types';

const FTS5_RELATED = /items_fts|fts5/i;
const TEST_KEY = Buffer.from('fedcba9876543210fedcba9876543210', 'utf-8');
const TEST_VAULT_ID = 'vault-commit-test';

let testDb: SqlJsDatabase | null = null;
let tempDir = '';
let attachmentsDir = '';

vi.mock('@main/database/connection', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  return {
    getDatabase: () => testDb,
    isDatabaseOpen: () => testDb !== null,
    getActiveVaultId: () => TEST_VAULT_ID,
    saveDatabase: vi.fn(),
    atomicWriteFile: (target: string, data: Buffer) => {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data);
    },
  };
});

vi.mock('@main/file-system/vaultPathResolver', () => ({
  resolveVaultAttachmentsDir: () => attachmentsDir,
}));

vi.mock('@main/file-system/vaultRegistry', () => ({
  getVaultById: () => ({ id: TEST_VAULT_ID, storageMode: 'portable', name: 'Test Vault' }),
}));

const { commitImportPayload } = await import('@main/import-export/importCommit');

const folderRepo = new FolderRepository();
const itemRepo = new ItemRepository();
const tagRepo = new TagRepository();
const historyRepo = new PasswordHistoryRepository();
const customFieldRepo = new CustomFieldRepository();
const fileRepo = new FileAttachmentRepository();

async function createDb(): Promise<SqlJsDatabase> {
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  db.run('PRAGMA foreign_keys = ON');
  db.run('PRAGMA journal_mode = MEMORY');

  const schemaPath = join(__dirname, '..', '..', '..', 'src', 'main', 'database', 'schema.sql');
  const schema = readFileSync(schemaPath, 'utf-8');
  const statements = schema
    .split('\n')
    .filter((l) => !l.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((s) => s.trim() + ';')
    .filter((s) => s.length > 1);

  for (const stmt of statements) {
    if (FTS5_RELATED.test(stmt)) continue;
    try {
      db.run(stmt);
    } catch {
      /* ignore FTS triggers */
    }
  }
  return db;
}

const emptyResolution: DuplicateResolutionMap = {
  items: [],
  globalResolution: 'skip',
  perItemResolutions: {},
};

describe('commitImportPayload (full-fidelity round-trip)', () => {
  beforeAll(async () => {
    testDb = await createDb();
    tempDir = join(tmpdir(), `spm-import-commit-${Date.now()}`);
    attachmentsDir = join(tempDir, 'attachments');
    mkdirSync(attachmentsDir, { recursive: true });
  });

  afterAll(() => {
    if (testDb) {
      testDb.close();
      testDb = null;
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    if (!testDb) return;
    testDb.run('DELETE FROM item_tags');
    testDb.run('DELETE FROM item_custom_fields');
    testDb.run('DELETE FROM item_password_history');
    testDb.run('DELETE FROM attachments');
    testDb.run('DELETE FROM items');
    testDb.run('DELETE FROM tags');
    testDb.run('DELETE FROM folders');
  });

  it('persists hierarchical folders, case-insensitive tags, favorites, OTP, history, custom fields, and attachments', () => {
    // Pre-existing root folder and tag (different casing) should be reused.
    const existingRoot = folderRepo.create(null, 'Work');
    const existingTag = tagRepo.create('dev', '#10b981');

    const now = Date.now();
    const payload: ImportPayload = {
      folders: [
        {
          id: 'old-root',
          parentId: null,
          name: 'Work',
          emoji: '💼',
          coverImage: null,
          createdAt: now,
          updatedAt: now,
          sortOrder: 0,
        },
        {
          id: 'old-child',
          parentId: 'old-root',
          name: 'Cloud',
          emoji: '☁️',
          coverImage: null,
          createdAt: now,
          updatedAt: now,
          sortOrder: 1,
        },
      ],
      tags: [
        { id: 't-dev', name: 'DEV', color: '#6366f1' },
        { id: 't-prod', name: 'Prod', color: '#ef4444' },
      ],
      items: [
        {
          id: 'old-item-1',
          folderId: 'old-child',
          title: 'AWS Console',
          username: 'admin@acme.test',
          password: 'new-strong-password',
          url: 'https://aws.amazon.com',
          notes: 'Production account',
          emoji: null,
          coverImage: null,
          createdAt: now,
          updatedAt: now,
          passwordUpdatedAt: now - 2000,
          isFavorite: true,
          sortOrder: 0,
          tagIds: ['t-dev', 't-prod'],
          otp: {
            secret: 'JBSWY3DPEHPK3PXP',
            period: 30,
            digits: 6,
            algorithm: 'SHA1',
          },
          passwordHistory: [{ password: 'archived-password-1', changedAt: now - 10_000 }],
          customFields: [
            { label: 'Account ID', fieldType: 'text', value: '123456789012', sortOrder: 0 },
          ],
        },
      ],
      attachments: [
        {
          id: 'att-1',
          itemId: 'old-item-1',
          folderId: null,
          fileName: '../../secret-notes.txt',
          mimeType: 'text/plain',
          fileSize: 13,
          rawData: Buffer.from('top-secret-42', 'utf-8'),
          createdAt: now,
        },
        {
          id: 'att-bad',
          itemId: 'old-item-1',
          folderId: null,
          fileName: 'malware.exe',
          mimeType: 'application/octet-stream',
          fileSize: 4,
          rawData: Buffer.from('MZ00'),
          createdAt: now,
        },
      ],
    };

    const result = commitImportPayload({
      payload,
      resolutionMap: emptyResolution,
      key: TEST_KEY,
      vaultId: TEST_VAULT_ID,
    });

    expect(result.importedCount).toBe(1);
    expect(result.replacedCount).toBe(0);
    expect(result.foldersCreated).toBe(1); // only 'Cloud' created; 'Work' reused
    expect(result.tagsCreated).toBe(1); // only 'Prod' created; 'dev' reused
    expect(result.attachmentsImported).toBe(1);
    expect(result.attachmentsSkipped).toBe(1);

    const folders = folderRepo.getFlatList();
    expect(folders).toHaveLength(2);
    const cloud = folders.find((f) => f.name === 'Cloud')!;
    expect(cloud.parentId).toBe(existingRoot.id);

    const [item] = itemRepo.getAll();
    expect(item.folderId).toBe(cloud.id);
    expect(item.isFavorite).toBe(true);
    expect(decryptString(Buffer.from(item.passwordEncrypted!), TEST_KEY)).toBe(
      'new-strong-password',
    );
    expect(decryptString(Buffer.from(item.notesEncrypted!), TEST_KEY)).toBe('Production account');
    expect(decryptString(Buffer.from(item.otpSecretEncrypted!), TEST_KEY)).toBe('JBSWY3DPEHPK3PXP');
    expect(item.otpPeriod).toBe(30);
    expect(item.otpDigits).toBe(6);
    expect(item.otpAlgorithm).toBe('SHA1');

    const itemTags = tagRepo.getByItem(item.id);
    expect(itemTags.map((t) => t.id)).toContain(existingTag.id);
    expect(itemTags.map((t) => t.name)).toContain('Prod');

    const history = historyRepo.getByItemId(item.id);
    expect(history).toHaveLength(1);
    expect(decryptString(Buffer.from(history[0].passwordEncrypted), TEST_KEY)).toBe(
      'archived-password-1',
    );

    const fields = customFieldRepo.getByItemId(item.id);
    expect(fields).toHaveLength(1);
    expect(fields[0].label).toBe('Account ID');
    expect(decryptString(Buffer.from(fields[0].valueEncrypted), TEST_KEY)).toBe('123456789012');

    const [att] = fileRepo.getByItem(item.id);
    expect(att.fileName).toBe('secret-notes.txt');
    // Portable vault stores relative filename (never absolute path).
    expect(att.storagePath).not.toContain('/');
    expect(att.storagePath).not.toContain('\\');
    const diskPath = join(attachmentsDir, att.storagePath);
    expect(existsSync(diskPath)).toBe(true);
    const decryptedBytes = decryptAES256GCM(deserializeEncrypted(readFileSync(diskPath)), TEST_KEY);
    expect(decryptedBytes.toString('utf-8')).toBe('top-secret-42');
  });

  it('updates existing items, archives old passwords, and increments replacedCount for replace resolution', () => {
    const folder = folderRepo.create(null, 'Main');
    const existing = itemRepo.create(folder.id, {
      title: 'Example',
      username: 'old-user',
      passwordEncrypted: encryptString('old-password', TEST_KEY) as unknown as ArrayBuffer,
      url: 'https://example.com',
    });

    const payload: ImportPayload = {
      folders: [],
      tags: [{ id: 'tag-new', name: 'Updated', color: '#3b82f6' }],
      items: [
        {
          id: 'imp-1',
          folderId: '',
          title: 'Example',
          username: 'new-user',
          password: 'replaced-password',
          url: 'https://example.com',
          notes: 'Updated notes',
          emoji: null,
          coverImage: null,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          isFavorite: true,
          sortOrder: 0,
          tagIds: ['tag-new'],
          otp: {
            secret: 'JBSWY3DPEHPK3PXP',
            period: 30,
            digits: 6,
            algorithm: 'SHA1',
          },
        },
      ],
      attachments: [],
    };

    const resolutionMap: DuplicateResolutionMap = {
      items: [
        {
          importItemIndex: 0,
          importItemTitle: 'Example',
          importItemUrl: 'https://example.com',
          existingItemId: existing.id,
          existingItemTitle: 'Example',
          existingItemUrl: 'https://example.com',
        },
      ],
      globalResolution: 'replace',
      perItemResolutions: {},
    };

    const result = commitImportPayload({
      payload,
      resolutionMap,
      key: TEST_KEY,
      vaultId: TEST_VAULT_ID,
    });

    expect(result.replacedCount).toBe(1);
    expect(result.importedCount).toBe(0);
    expect(itemRepo.getAll()).toHaveLength(1);

    const updated = itemRepo.getById(existing.id)!;
    expect(updated.username).toBe('new-user');
    expect(updated.isFavorite).toBe(true);
    expect(decryptString(Buffer.from(updated.passwordEncrypted!), TEST_KEY)).toBe(
      'replaced-password',
    );
    expect(decryptString(Buffer.from(updated.notesEncrypted!), TEST_KEY)).toBe('Updated notes');
    expect(decryptString(Buffer.from(updated.otpSecretEncrypted!), TEST_KEY)).toBe(
      'JBSWY3DPEHPK3PXP',
    );
    expect(tagRepo.getByItem(existing.id).map((t) => t.name)).toEqual(['Updated']);

    // Old password must have been archived to history before overwrite.
    const history = historyRepo.getByItemId(existing.id);
    expect(history).toHaveLength(1);
    expect(decryptString(Buffer.from(history[0].passwordEncrypted), TEST_KEY)).toBe('old-password');
  });
});
