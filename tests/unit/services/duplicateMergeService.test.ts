import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { Database as SqlJsDatabase } from 'sql.js';
import { createTestDatabase, destroyTestDatabase } from '../../helpers/testDatabase';
import {
  buildDuplicateMergePreview,
  executeDuplicateMerge,
} from '@main/services/duplicateMergeService';
import { ItemRepository } from '@main/database/repositories/ItemRepository';
import { FolderRepository } from '@main/database/repositories/FolderRepository';
import { CustomFieldRepository } from '@main/database/repositories/CustomFieldRepository';
import { FileAttachmentRepository } from '@main/database/repositories/FileAttachmentRepository';
import { PasswordHistoryRepository } from '@main/database/repositories/PasswordHistoryRepository';
import { TagRepository } from '@main/database/repositories/TagRepository';
import { TrashRepository } from '@main/database/repositories/TrashRepository';
import { encryptString, decryptString } from '@main/crypto/encryption';
import { secureClear } from '@shared/secureMemory';
import type { DuplicateMergeOptions } from '@shared/types';

const mockState = vi.hoisted(() => ({
  db: null as SqlJsDatabase | null,
  open: true,
}));

vi.mock('@main/database/connection', () => ({
  getDatabase: () => mockState.db,
  getActiveVaultId: () => 'test-vault',
  isDatabaseOpen: () => mockState.open,
  saveDatabase: () => undefined,
  initializeSqlJs: vi.fn().mockResolvedValue(undefined),
  closeDatabase: vi.fn(),
  openDatabase: vi.fn(),
}));

const DEK = Buffer.alloc(32, 7);

const itemRepo = new ItemRepository();
const folderRepo = new FolderRepository();
const customFieldRepo = new CustomFieldRepository();
const attachmentRepo = new FileAttachmentRepository();
const historyRepo = new PasswordHistoryRepository();
const tagRepo = new TagRepository();
const trashRepo = new TrashRepository();

function enc(value: string): ArrayBuffer {
  return encryptString(value, DEK) as unknown as ArrayBuffer;
}

function defaultOptions(overrides: Partial<DuplicateMergeOptions> = {}): DuplicateMergeOptions {
  return {
    notesStrategy: 'append_others',
    mergeTags: true,
    mergeCustomFields: true,
    mergeAdditionalUrls: true,
    moveAttachments: true,
    preserveFavorite: true,
    ...overrides,
  };
}

describe('duplicateMergeService (Fase 3)', () => {
  let db: SqlJsDatabase;
  let folderId: string;

  beforeAll(async () => {
    db = await createTestDatabase();
  });

  afterAll(() => {
    destroyTestDatabase();
  });

  beforeEach(() => {
    mockState.db = db;
    mockState.open = true;
    // Clean every table in FK-safe order.
    db.run('DROP TRIGGER IF EXISTS fail_merge_delete');
    db.run('DELETE FROM trash');
    db.run('DELETE FROM item_password_history');
    db.run('DELETE FROM item_custom_fields');
    db.run('DELETE FROM attachments');
    db.run('DELETE FROM item_tags');
    db.run('DELETE FROM items');
    db.run('DELETE FROM tags');
    db.run('DELETE FROM folders');
    folderId = folderRepo.create(null, 'Main').id;
  });

  function createLogin(
    title: string,
    opts: {
      password?: string | null;
      notes?: string | null;
      url?: string;
      otpSecret?: string;
      username?: string;
    } = {},
  ): string {
    const item = itemRepo.create(folderId, {
      title,
      username: opts.username ?? 'user@example.com',
      passwordEncrypted: opts.password ? enc(opts.password) : null,
      notesEncrypted: opts.notes ? enc(opts.notes) : null,
      url: opts.url ?? 'https://example.com',
      ...(opts.otpSecret
        ? {
            otpSecretEncrypted: enc(opts.otpSecret),
            otpPeriod: 30,
            otpDigits: 6,
            otpAlgorithm: 'SHA1',
          }
        : {}),
    });
    return item.id;
  }

  it('builds a zero-secret preview and detects differing passwords', () => {
    const a = createLogin('Alpha', {
      password: 'SuperSecretAlpha!',
      notes: 'private-note-alpha',
      otpSecret: 'JBSWY3DPEHPK3PXP',
    });
    const b = createLogin('Beta', { password: 'SuperSecretBeta!' });

    customFieldRepo.replaceForItem(b, [
      {
        label: 'Hidden Token',
        fieldType: 'hidden',
        valueEncrypted: enc('hidden-field-value') as unknown as ArrayBuffer,
        sortOrder: 0,
      },
    ]);

    const preview = buildDuplicateMergePreview([a, b], DEK);
    const serialized = JSON.stringify(preview);

    expect(preview.items).toHaveLength(2);
    expect(preview.hasDifferingPasswords).toBe(true);
    expect(preview.recommendedPrimaryId).toBe(a);
    expect(preview.items.find((item) => item.id === a)?.hasOtp).toBe(true);
    expect(preview.items.find((item) => item.id === a)?.passwordFingerprint).toMatch(
      /^[0-9a-f]{8}$/,
    );
    expect(preview.items.find((item) => item.id === b)?.customFieldLabels).toEqual([
      'Hidden Token',
    ]);

    expect(serialized).not.toContain('SuperSecretAlpha!');
    expect(serialized).not.toContain('SuperSecretBeta!');
    expect(serialized).not.toContain('private-note-alpha');
    expect(serialized).not.toContain('hidden-field-value');
    expect(serialized).not.toContain('JBSWY3DPEHPK3PXP');

    // Same passwords → no conflict banner.
    const c = createLogin('Gamma', { password: 'SuperSecretAlpha!' });
    expect(buildDuplicateMergePreview([a, c], DEK).hasDifferingPasswords).toBe(false);
  });

  it('archives differing passwords and duplicate history capped at 20 entries', () => {
    const primary = createLogin('Primary', { password: 'PrimaryPassword1!' });
    const dup = createLogin('Duplicate', { password: 'DuplicatePassword2!' });

    for (let i = 0; i < 25; i++) {
      historyRepo.add(dup, enc(`OldPassword-${i}`) as unknown as ArrayBuffer, 1_000 + i);
    }

    const result = executeDuplicateMerge(
      {
        primaryItemId: primary,
        duplicateItemIds: [dup],
        options: defaultOptions(),
      },
      DEK,
    );

    expect(result.archivedPasswordCount).toBeGreaterThan(0);
    const history = historyRepo.getByItemId(primary, 50);
    expect(history).toHaveLength(20);

    // Newest archived password is the duplicate's current password.
    const newestBuf = Buffer.from(history[0].passwordEncrypted);
    try {
      expect(decryptString(newestBuf, DEK)).toBe('DuplicatePassword2!');
    } finally {
      secureClear(newestBuf);
    }
  });

  it('re-encrypts TOTP from a duplicate with a fresh IV', () => {
    const primary = createLogin('Primary', { password: 'Pass1!' });
    const dup = createLogin('WithOtp', { password: 'Pass1!', otpSecret: 'JBSWY3DPEHPK3PXP' });
    const dupBefore = itemRepo.getById(dup)!;

    const result = executeDuplicateMerge(
      {
        primaryItemId: primary,
        duplicateItemIds: [dup],
        options: defaultOptions(),
      },
      DEK,
    );

    expect(result.mergedCount).toBe(1);
    const merged = itemRepo.getById(primary)!;
    expect(merged.otpSecretEncrypted).not.toBeNull();
    expect(merged.otpPeriod).toBe(30);
    expect(merged.otpDigits).toBe(6);
    expect(merged.otpAlgorithm).toBe('SHA1');

    const mergedBuf = Buffer.from(merged.otpSecretEncrypted!);
    const originalBuf = Buffer.from(dupBefore.otpSecretEncrypted!);
    try {
      expect(decryptString(mergedBuf, DEK)).toBe('JBSWY3DPEHPK3PXP');
      expect(mergedBuf.equals(originalBuf)).toBe(false);
    } finally {
      secureClear(mergedBuf);
      secureClear(originalBuf);
    }
  });

  it('merges notes, tags, dedups custom fields, and adds alternate URLs', () => {
    const primary = createLogin('Primary', {
      password: 'SamePassword1!',
      notes: 'Primary notes',
      url: 'https://primary.example.com',
    });
    const dup = createLogin('Dup', {
      password: 'SamePassword1!',
      notes: 'Duplicate notes',
      url: 'https://alternate.example.com/login',
    });

    const tagA = tagRepo.create('Work');
    const tagB = tagRepo.create('Finance');
    tagRepo.attachToItem(primary, tagA.id);
    tagRepo.attachToItem(dup, tagA.id);
    tagRepo.attachToItem(dup, tagB.id);

    customFieldRepo.replaceForItem(primary, [
      {
        label: 'Region',
        fieldType: 'text',
        valueEncrypted: enc('ID') as unknown as ArrayBuffer,
        sortOrder: 0,
      },
    ]);
    customFieldRepo.replaceForItem(dup, [
      {
        label: 'region',
        fieldType: 'text',
        valueEncrypted: enc('ID') as unknown as ArrayBuffer,
        sortOrder: 0,
      },
      {
        label: 'Account ID',
        fieldType: 'text',
        valueEncrypted: enc('998877') as unknown as ArrayBuffer,
        sortOrder: 1,
      },
    ]);

    const result = executeDuplicateMerge(
      {
        primaryItemId: primary,
        duplicateItemIds: [dup],
        options: defaultOptions(),
      },
      DEK,
    );

    expect(result.addedTagCount).toBe(1);
    expect(
      tagRepo
        .getByItem(primary)
        .map((tag) => tag.id)
        .sort(),
    ).toEqual([tagA.id, tagB.id].sort());

    expect(result.addedCustomFieldCount).toBe(2);
    const fields = customFieldRepo.getByItemId(primary);
    const labels = fields.map((field) => field.label);
    expect(labels).toContain('Region');
    expect(labels).toContain('Account ID');
    expect(labels).toContain('Alternate URL');
    expect(labels.filter((label) => label.toLowerCase() === 'region')).toHaveLength(1);

    const alt = fields.find((field) => field.label === 'Alternate URL')!;
    expect(alt.fieldType).toBe('url');
    const altBuf = Buffer.from(alt.valueEncrypted);
    try {
      expect(decryptString(altBuf, DEK)).toBe('https://alternate.example.com/login');
    } finally {
      secureClear(altBuf);
    }

    const merged = itemRepo.getById(primary)!;
    const notesBuf = Buffer.from(merged.notesEncrypted!);
    try {
      const notes = decryptString(notesBuf, DEK);
      expect(notes).toContain('Primary notes');
      expect(notes).toContain('Duplicate notes');
    } finally {
      secureClear(notesBuf);
    }
  });

  it('re-parents attachments and soft-deletes duplicates into Trash', () => {
    const primary = createLogin('Primary', { password: 'Pass1!' });
    const dup = createLogin('Dup', { password: 'Pass1!' });

    attachmentRepo.create(dup, null, 'doc.txt', 'text/plain', 12, 'vault/attachments/doc.enc');

    const result = executeDuplicateMerge(
      {
        primaryItemId: primary,
        duplicateItemIds: [dup],
        options: defaultOptions({ preserveFavorite: true }),
      },
      DEK,
    );

    expect(result.movedAttachmentCount).toBe(1);
    expect(result.trashedItemIds).toEqual([dup]);
    expect(result.mergedCount).toBe(1);

    const primaryAttachments = attachmentRepo.getByItem(primary);
    expect(primaryAttachments).toHaveLength(1);
    expect(primaryAttachments[0].fileName).toBe('doc.txt');
    expect(attachmentRepo.getByItem(dup)).toHaveLength(0);

    expect(itemRepo.getById(dup)).toBeNull();
    const trash = trashRepo.getAll();
    expect(trash).toHaveLength(1);
    expect(trash[0].originalType).toBe('item');
    expect(trash[0].originalId).toBe(dup);
    expect(trash[0].dataEncrypted).toBeTruthy();
  });

  it('rolls back the entire merge when an error occurs mid-transaction', () => {
    const primary = createLogin('Primary', { password: 'PrimaryPass1!' });
    const dup = createLogin('Dup', { password: 'DuplicatePass2!' });

    const tag = tagRepo.create('Work');
    tagRepo.attachToItem(dup, tag.id);
    customFieldRepo.replaceForItem(dup, [
      {
        label: 'Extra',
        fieldType: 'text',
        valueEncrypted: enc('value') as unknown as ArrayBuffer,
        sortOrder: 0,
      },
    ]);

    db.run(
      `CREATE TRIGGER fail_merge_delete BEFORE DELETE ON items
       BEGIN SELECT RAISE(ABORT, 'simulated delete failure'); END`,
    );

    expect(() =>
      executeDuplicateMerge(
        {
          primaryItemId: primary,
          duplicateItemIds: [dup],
          options: defaultOptions(),
        },
        DEK,
      ),
    ).toThrow(/simulated delete failure/);

    // Everything must be back to its pre-merge state.
    const primaryAfter = itemRepo.getById(primary)!;
    expect(customFieldRepo.getByItemId(primary)).toHaveLength(0);
    expect(tagRepo.getByItem(primary)).toHaveLength(0);
    expect(historyRepo.getByItemId(primary)).toHaveLength(0);
    expect(itemRepo.getById(dup)).not.toBeNull();
    expect(trashRepo.getAll()).toHaveLength(0);

    const primaryPwBuf = Buffer.from(primaryAfter.passwordEncrypted!);
    try {
      expect(decryptString(primaryPwBuf, DEK)).toBe('PrimaryPass1!');
    } finally {
      secureClear(primaryPwBuf);
    }
  });

  it('validates item count, uniqueness, and option types', () => {
    const a = createLogin('A', { password: 'Pass1!' });
    const b = createLogin('B', { password: 'Pass1!' });

    expect(() => buildDuplicateMergePreview([a], DEK)).toThrow(/between 2 and 10/);
    expect(() => buildDuplicateMergePreview([a, a], DEK)).toThrow(/unique/);
    expect(() => buildDuplicateMergePreview([a, 'not-valid-id!'], DEK)).toThrow();
    expect(() =>
      executeDuplicateMerge(
        { primaryItemId: a, duplicateItemIds: [a], options: defaultOptions() },
        DEK,
      ),
    ).toThrow(/unique/);
    expect(() =>
      executeDuplicateMerge(
        {
          primaryItemId: a,
          duplicateItemIds: [b],
          options: { ...defaultOptions(), mergeTags: 'yes' as unknown as boolean },
        },
        DEK,
      ),
    ).toThrow(/must be a boolean/);
    expect(() =>
      executeDuplicateMerge(
        {
          primaryItemId: a,
          duplicateItemIds: [b],
          options: { ...defaultOptions(), notesStrategy: 'bogus' as never },
        },
        DEK,
      ),
    ).toThrow(/notes merge strategy/);
  });
});
