import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { Database as SqlJsDatabase } from 'sql.js';
import { createTestDatabase, destroyTestDatabase } from '../../helpers/testDatabase';
import {
  captureItemRevisionBeforeUpdate,
  clearItemRevisions,
  detectChangedRevisionFields,
  getItemRevisionDetail,
  listItemRevisions,
  restoreItemRevision,
  type ItemRevisionUpdatePayload,
} from '@main/services/itemRevisionService';
import { ItemRepository } from '@main/database/repositories/ItemRepository';
import { FolderRepository } from '@main/database/repositories/FolderRepository';
import { CustomFieldRepository } from '@main/database/repositories/CustomFieldRepository';
import { ItemRevisionRepository } from '@main/database/repositories/ItemRevisionRepository';
import { encryptString, decryptString } from '@main/crypto/encryption';
import { ITEM_REVISION_CONFIG } from '@shared/constants';
import type { ItemRevisionFieldKey, ItemRevisionSnapshot } from '@shared/types';

const connState = vi.hoisted(() => ({
  db: null as SqlJsDatabase | null,
  open: true,
  saveDatabase: vi.fn(),
}));

vi.mock('@main/database/connection', () => ({
  getDatabase: () => connState.db,
  isDatabaseOpen: () => connState.open,
  saveDatabase: () => connState.saveDatabase(),
  getActiveVaultId: () => 'revision-test-vault',
  initializeSqlJs: vi.fn().mockResolvedValue(undefined),
  closeDatabase: vi.fn(),
  openDatabase: vi.fn(),
}));

const searchMocks = vi.hoisted(() => ({
  upsertIndexedItem: vi.fn(),
}));

vi.mock('@main/services/searchIndexService', () => ({
  upsertIndexedItem: searchMocks.upsertIndexedItem,
}));

const auditMocks = vi.hoisted(() => ({
  recordAuditEvent: vi.fn(),
}));

vi.mock('@main/services/auditLogService', () => ({
  recordAuditEvent: auditMocks.recordAuditEvent,
}));

const DEK = Buffer.alloc(32, 9);

const itemRepo = new ItemRepository();
const folderRepo = new FolderRepository();
const customFieldRepo = new CustomFieldRepository();
const revisionRepo = new ItemRevisionRepository();

function enc(value: string): ArrayBuffer {
  return encryptString(value, DEK) as unknown as ArrayBuffer;
}

function dec(value: ArrayBuffer | null): string | null {
  if (!value) return null;
  return decryptString(Buffer.from(value), DEK);
}

function clearTables(): void {
  if (!connState.db) return;
  connState.db.run('DELETE FROM item_revisions');
  connState.db.run('DELETE FROM item_custom_fields');
  connState.db.run('DELETE FROM item_password_history');
  connState.db.run('DELETE FROM item_tags');
  connState.db.run('DELETE FROM attachments');
  connState.db.run('DELETE FROM items');
  connState.db.run('DELETE FROM folders');
  connState.db.run(
    "INSERT OR REPLACE INTO settings (key, value) VALUES ('itemRevisionsEnabled', 'true')",
  );
}

function makeSnapshot(overrides: Partial<ItemRevisionSnapshot> = {}): ItemRevisionSnapshot {
  return {
    version: 1,
    title: 'Title',
    username: 'alice',
    url: 'https://example.com',
    urlMatchMode: 'base_domain',
    notes: null,
    otp: null,
    customFields: [],
    ...overrides,
  };
}

describe('itemRevisionService (Fase 2)', () => {
  let folderId: string;

  beforeAll(async () => {
    connState.db = await createTestDatabase();
  });

  afterAll(() => {
    destroyTestDatabase();
    connState.db = null;
  });

  beforeEach(() => {
    clearTables();
    connState.open = true;
    connState.saveDatabase.mockClear();
    searchMocks.upsertIndexedItem.mockClear();
    auditMocks.recordAuditEvent.mockClear();
    folderId = folderRepo.create(null, 'Main').id;
  });

  function createItem(
    title: string,
    opts: {
      username?: string;
      url?: string;
      urlMatchMode?: 'base_domain' | 'host' | 'host_port' | 'exact' | 'never';
      notes?: string | null;
      password?: string | null;
      otpSecret?: string;
    } = {},
  ): ReturnType<ItemRepository['create']> {
    return itemRepo.create(folderId, {
      title,
      username: opts.username ?? 'alice',
      url: opts.url ?? 'https://example.com',
      urlMatchMode: opts.urlMatchMode ?? 'base_domain',
      notesEncrypted: opts.notes ? enc(opts.notes) : null,
      passwordEncrypted: opts.password ? enc(opts.password) : null,
      ...(opts.otpSecret
        ? {
            otpSecretEncrypted: enc(opts.otpSecret),
            otpPeriod: 30,
            otpDigits: 6,
            otpAlgorithm: 'SHA1',
          }
        : {}),
    });
  }

  describe('detectChangedRevisionFields', () => {
    it('returns all tracked fields in canonical order', () => {
      const current = makeSnapshot();
      const payload: ItemRevisionUpdatePayload = {
        title: 'New Title',
        username: 'bob',
        url: 'https://new.example.com',
        urlMatchMode: 'exact',
        notes: 'changed notes',
        customFields: [{ label: 'API Key', fieldType: 'hidden', value: 'secret', sortOrder: 0 }],
        otpConfig: { secret: 'JBSWY3DPEHPK3PXP', period: 30, digits: 6, algorithm: 'SHA1' },
      };

      expect(detectChangedRevisionFields(current, payload)).toEqual([
        'title',
        'username',
        'url',
        'urlMatchMode',
        'notes',
        'customFields',
        'otp',
      ]);
    });

    it('returns [] when nothing changed or payload carries no tracked fields', () => {
      const current = makeSnapshot({
        notes: 'same notes',
        otp: { secret: 'JBSWY3DPEHPK3PXP', period: 30, digits: 6, algorithm: 'SHA1' },
        customFields: [{ label: 'API Key', fieldType: 'hidden', value: 'v', sortOrder: 0 }],
      });

      expect(detectChangedRevisionFields(current, {})).toEqual([]);
      expect(
        detectChangedRevisionFields(current, {
          title: current.title,
          username: current.username,
          url: current.url,
          urlMatchMode: current.urlMatchMode,
          notes: current.notes ?? undefined,
          otpConfig: current.otp,
          customFields: current.customFields,
        }),
      ).toEqual([]);
    });

    it('treats null and empty notes as equivalent, but non-empty notes as a change', () => {
      expect(detectChangedRevisionFields(makeSnapshot({ notes: null }), { notes: '' })).toEqual([]);
      expect(detectChangedRevisionFields(makeSnapshot({ notes: '' }), { notes: null })).toEqual([]);
      expect(detectChangedRevisionFields(makeSnapshot({ notes: null }), { notes: 'x' })).toEqual([
        'notes',
      ]);
      expect(detectChangedRevisionFields(makeSnapshot({ notes: 'x' }), { notes: null })).toEqual([
        'notes',
      ]);
    });

    it('ignores custom field ordering differences and detects value changes', () => {
      const current = makeSnapshot({
        customFields: [
          { label: 'A', fieldType: 'text', value: '1', sortOrder: 0 },
          { label: 'B', fieldType: 'text', value: '2', sortOrder: 1 },
        ],
      });

      expect(
        detectChangedRevisionFields(current, {
          customFields: [
            { label: 'B', fieldType: 'text', value: '2', sortOrder: 1 },
            { label: 'A', fieldType: 'text', value: '1', sortOrder: 0 },
          ],
        }),
      ).toEqual([]);

      expect(
        detectChangedRevisionFields(current, {
          customFields: [
            { label: 'A', fieldType: 'text', value: 'changed', sortOrder: 0 },
            { label: 'B', fieldType: 'text', value: '2', sortOrder: 1 },
          ],
        }),
      ).toEqual(['customFields']);
    });
  });

  describe('captureItemRevisionBeforeUpdate', () => {
    it('stores the pre-update snapshot encrypted with no plaintext in the raw blob', () => {
      const item = createItem('Original Title', {
        username: 'alice@example.com',
        url: 'https://old.example.com',
        notes: 'TOP_SECRET_NOTE /secret',
        password: 'keep-me-password',
        otpSecret: 'JBSWY3DPEHPK3PXP',
      });
      customFieldRepo.replaceForItem(item.id, [
        {
          label: 'API Key',
          fieldType: 'hidden',
          valueEncrypted: enc('HIDDEN_FIELD_SECRET'),
          sortOrder: 0,
        },
      ]);
      const existing = itemRepo.getById(item.id)!;

      const meta = captureItemRevisionBeforeUpdate({
        item: existing,
        payload: { notes: 'different notes' },
        dek: DEK,
        now: 1_000_000,
      });

      expect(meta).not.toBeNull();
      expect(meta!.changedFields).toEqual(['notes']);
      expect(meta!.reason).toBe('edit');
      expect(meta!.createdAt).toBe(1_000_000);

      const detail = getItemRevisionDetail(item.id, meta!.id, DEK);
      expect(detail.snapshot.version).toBe(1);
      expect(detail.snapshot.title).toBe('Original Title');
      expect(detail.snapshot.username).toBe('alice@example.com');
      expect(detail.snapshot.url).toBe('https://old.example.com');
      expect(detail.snapshot.notes).toBe('TOP_SECRET_NOTE /secret');
      expect(detail.snapshot.otp).toEqual({
        secret: 'JBSWY3DPEHPK3PXP',
        period: 30,
        digits: 6,
        algorithm: 'SHA1',
      });
      expect(detail.snapshot.customFields).toEqual([
        { label: 'API Key', fieldType: 'hidden', value: 'HIDDEN_FIELD_SECRET', sortOrder: 0 },
      ]);

      // Raw DB blob must be ciphertext only: no plaintext secret material.
      const record = revisionRepo.getById(meta!.id)!;
      const rawBlobText = Buffer.from(record.snapshotEncrypted).toString('utf-8');
      expect(rawBlobText).not.toContain('TOP_SECRET_NOTE');
      expect(rawBlobText).not.toContain('HIDDEN_FIELD_SECRET');
      expect(rawBlobText).not.toContain('JBSWY3DPEHPK3PXP');
      expect(rawBlobText).not.toContain('alice@example.com');
      expect(rawBlobText).not.toContain('Original Title');
    });

    it('returns null when no tracked field changed or payload has none', () => {
      const item = createItem('Original', { notes: 'same notes' });

      expect(
        captureItemRevisionBeforeUpdate({ item, payload: {}, dek: DEK, now: 1_000_000 }),
      ).toBeNull();
      expect(
        captureItemRevisionBeforeUpdate({
          item,
          payload: { notes: 'same notes' },
          dek: DEK,
          now: 1_000_000,
        }),
      ).toBeNull();
      expect(listItemRevisions(item.id)).toHaveLength(0);
    });

    it('respects the itemRevisionsEnabled=false setting', () => {
      const item = createItem('Original', { notes: 'old' });
      connState.db!.run(
        "INSERT OR REPLACE INTO settings (key, value) VALUES ('itemRevisionsEnabled', 'false')",
      );

      const meta = captureItemRevisionBeforeUpdate({
        item,
        payload: { notes: 'new' },
        dek: DEK,
        now: 1_000_000,
      });

      expect(meta).toBeNull();
      expect(listItemRevisions(item.id)).toHaveLength(0);
    });

    it('coalesces consecutive edit revisions within 60 seconds into one revision with a field union', () => {
      const item = createItem('Original Title', { notes: 'old notes' });

      const first = captureItemRevisionBeforeUpdate({
        item,
        payload: { notes: 'new notes' },
        dek: DEK,
        now: 1_000_000,
      });
      expect(first).not.toBeNull();
      expect(first!.changedFields).toEqual(['notes']);

      const second = captureItemRevisionBeforeUpdate({
        item,
        payload: { title: 'Renamed' },
        dek: DEK,
        now: 1_030_000,
      });
      expect(second).not.toBeNull();
      expect(second!.id).toBe(first!.id);
      expect(second!.changedFields).toEqual(['title', 'notes']);

      const list = listItemRevisions(item.id);
      expect(list).toHaveLength(1);
      expect(list[0].changedFields).toEqual(['title', 'notes']);
      expect(list[0].createdAt).toBe(1_000_000);

      // Snapshot stays the state at the start of the burst.
      const detail = getItemRevisionDetail(item.id, first!.id, DEK);
      expect(detail.snapshot.title).toBe('Original Title');
      expect(detail.snapshot.notes).toBe('old notes');

      // Outside the window a brand-new revision is created.
      const third = captureItemRevisionBeforeUpdate({
        item,
        payload: { username: 'bob' },
        dek: DEK,
        now: 1_000_000 + ITEM_REVISION_CONFIG.COALESCE_WINDOW_MS,
      });
      expect(third).not.toBeNull();
      expect(third!.id).not.toBe(first!.id);
      expect(third!.changedFields).toEqual(['username']);
      expect(listItemRevisions(item.id)).toHaveLength(2);
    });

    it('does not coalesce non-edit revisions within the window', () => {
      const item = createItem('Original', { notes: 'old' });

      const edit = captureItemRevisionBeforeUpdate({
        item,
        payload: { notes: 'new' },
        dek: DEK,
        now: 1_000_000,
      });
      const restored = captureItemRevisionBeforeUpdate({
        item,
        payload: { title: 'Other' },
        dek: DEK,
        reason: 'restore',
        now: 1_010_000,
      });

      expect(restored).not.toBeNull();
      expect(restored!.id).not.toBe(edit!.id);
      expect(restored!.reason).toBe('restore');
      expect(listItemRevisions(item.id)).toHaveLength(2);
    });

    it('encrypts identical snapshots with fresh IVs (distinct ciphertexts)', () => {
      const item = createItem('Original', { notes: 'old' });

      const first = captureItemRevisionBeforeUpdate({
        item,
        payload: { notes: 'new' },
        dek: DEK,
        now: 1_000_000,
      });
      const second = captureItemRevisionBeforeUpdate({
        item,
        payload: { notes: 'new' },
        dek: DEK,
        reason: 'restore',
        now: 1_000_001,
      });

      expect(first).not.toBeNull();
      expect(second).not.toBeNull();
      const blobA = Buffer.from(revisionRepo.getById(first!.id)!.snapshotEncrypted);
      const blobB = Buffer.from(revisionRepo.getById(second!.id)!.snapshotEncrypted);
      expect(blobA.equals(blobB)).toBe(false);

      const detailA = getItemRevisionDetail(item.id, first!.id, DEK);
      const detailB = getItemRevisionDetail(item.id, second!.id, DEK);
      expect(detailA.snapshot).toEqual(detailB.snapshot);
    });

    it('trims oversized notes with a truncation marker to fit MAX_SNAPSHOT_BYTES', () => {
      const hugeNotes = 'a'.repeat(ITEM_REVISION_CONFIG.MAX_SNAPSHOT_BYTES + 20_000);
      const item = createItem('Original', { notes: hugeNotes });

      const meta = captureItemRevisionBeforeUpdate({
        item,
        payload: { notes: 'changed' },
        dek: DEK,
        now: 1_000_000,
      });

      expect(meta).not.toBeNull();
      const detail = getItemRevisionDetail(item.id, meta!.id, DEK);
      expect(detail.snapshot.notes).not.toBeNull();
      expect(detail.snapshot.notes!.length).toBeLessThan(hugeNotes.length);
      expect(detail.snapshot.notes!.endsWith('\n…[revision truncated]')).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(detail.snapshot), 'utf8')).toBeLessThanOrEqual(
        ITEM_REVISION_CONFIG.MAX_SNAPSHOT_BYTES,
      );
    });

    it('skips capture when custom fields alone exceed the snapshot size limit', () => {
      const item = createItem('Original', { notes: null });
      customFieldRepo.replaceForItem(item.id, [
        {
          label: 'Huge',
          fieldType: 'text',
          valueEncrypted: enc('x'.repeat(ITEM_REVISION_CONFIG.MAX_SNAPSHOT_BYTES + 10_000)),
          sortOrder: 0,
        },
      ]);
      const existing = itemRepo.getById(item.id)!;

      const meta = captureItemRevisionBeforeUpdate({
        item: existing,
        payload: { notes: 'something' },
        dek: DEK,
        now: 1_000_000,
      });

      expect(meta).toBeNull();
      expect(listItemRevisions(item.id)).toHaveLength(0);
    });

    it('prunes revisions to MAX_REVISIONS_PER_ITEM', () => {
      const item = createItem('Original', { notes: 'old' });
      const total = ITEM_REVISION_CONFIG.MAX_REVISIONS_PER_ITEM + 3;
      for (let i = 0; i < total; i++) {
        captureItemRevisionBeforeUpdate({
          item,
          payload: { notes: `change-${i}` },
          dek: DEK,
          reason: 'restore',
          now: 1_000_000 + i * 1000,
        });
      }

      const list = listItemRevisions(item.id);
      expect(list).toHaveLength(ITEM_REVISION_CONFIG.MAX_REVISIONS_PER_ITEM);
      expect(Math.min(...list.map((entry) => entry.createdAt))).toBe(1_000_000 + 3 * 1000);
    });
  });

  describe('listItemRevisions', () => {
    it('returns metadata-only entries (no snapshotEncrypted) newest first', () => {
      const item = createItem('Original', { notes: 'old' });
      captureItemRevisionBeforeUpdate({
        item,
        payload: { notes: 'n1' },
        dek: DEK,
        reason: 'restore',
        now: 1_000_000,
      });
      captureItemRevisionBeforeUpdate({
        item,
        payload: { title: 'T2' },
        dek: DEK,
        reason: 'restore',
        now: 2_000_000,
      });

      const list = listItemRevisions(item.id);
      expect(list).toHaveLength(2);
      expect(list.map((entry) => entry.createdAt)).toEqual([2_000_000, 1_000_000]);
      for (const entry of list) {
        expect(Object.keys(entry).sort()).toEqual([
          'changedFields',
          'createdAt',
          'id',
          'itemId',
          'reason',
        ]);
      }
    });
  });

  describe('getItemRevisionDetail / restoreItemRevision anti-IDOR', () => {
    it('rejects reading or restoring another item revision', () => {
      const itemA = createItem('Item A', { notes: 'old a' });
      const itemB = createItem('Item B', { notes: 'old b' });
      const metaB = captureItemRevisionBeforeUpdate({
        item: itemB,
        payload: { notes: 'new b' },
        dek: DEK,
        now: 1_000_000,
      })!;

      expect(() => getItemRevisionDetail(itemA.id, metaB.id, DEK)).toThrow('Revision not found.');
      expect(() => restoreItemRevision(itemA.id, metaB.id, DEK)).toThrow('Revision not found.');
      expect(listItemRevisions(itemA.id)).toHaveLength(0);
    });
  });

  describe('restoreItemRevision', () => {
    it('restores selected notes only, archives a restore revision, and supports undo', () => {
      const oldNotes =
        '<p>Public intro</p><span data-secret="true" class="notion-secret-span">TOP_SECRET_NOTE</span>';
      const item = createItem('Original Title', { notes: oldNotes });
      const revision = captureItemRevisionBeforeUpdate({
        item,
        payload: { notes: 'new notes' },
        dek: DEK,
        now: 1_000_000,
      })!;

      // Simulate the persisted post-edit state.
      itemRepo.update(item.id, {
        title: 'Changed Title',
        notesEncrypted: enc('new notes'),
      });

      const restored = restoreItemRevision(item.id, revision.id, DEK, ['notes']);
      expect(restored.title).toBe('Changed Title');
      expect(dec(restored.notesEncrypted)).toBe(oldNotes);

      const list = listItemRevisions(item.id);
      expect(list).toHaveLength(2);
      const restoreRev = list[0];
      expect(restoreRev.reason).toBe('restore');
      expect(restoreRev.changedFields).toEqual(['notes']);

      // The archived restore revision holds the pre-restore state ('new notes').
      const restoreDetail = getItemRevisionDetail(item.id, restoreRev.id, DEK);
      expect(restoreDetail.snapshot.notes).toBe('new notes');
      expect(restoreDetail.snapshot.title).toBe('Changed Title');

      // Undo the restore: current 'oldNotes' is archived, 'new notes' comes back.
      const undone = restoreItemRevision(item.id, restoreRev.id, DEK, ['notes']);
      expect(dec(undone.notesEncrypted)).toBe('new notes');
      expect(undone.title).toBe('Changed Title');
      expect(listItemRevisions(item.id)).toHaveLength(3);
    });

    it('restores all tracked fields without touching password or passwordUpdatedAt', () => {
      const item = createItem('Original Title', {
        username: 'alice',
        url: 'https://old.example.com',
        urlMatchMode: 'exact',
        notes: 'old-notes-SECRET',
        password: 'keep-me-password',
        otpSecret: 'JBSWY3DPEHPK3PXP',
      });
      customFieldRepo.replaceForItem(item.id, [
        {
          label: 'API Key',
          fieldType: 'hidden',
          valueEncrypted: enc('HIDDEN_FIELD_SECRET'),
          sortOrder: 0,
        },
      ]);
      const before = itemRepo.getById(item.id)!;
      const originalNotesCiphertext = Buffer.from(before.notesEncrypted!);
      const originalPasswordUpdatedAt = before.passwordUpdatedAt;

      const revision = captureItemRevisionBeforeUpdate({
        item: before,
        payload: {
          title: 'New Title',
          username: 'bob',
          url: 'https://new.example.com',
          urlMatchMode: 'never',
          notes: 'new notes',
          otpConfig: null,
          customFields: [],
        },
        dek: DEK,
        now: 1_000_000,
      })!;
      expect(revision.changedFields).toEqual([
        'title',
        'username',
        'url',
        'urlMatchMode',
        'notes',
        'customFields',
        'otp',
      ]);

      // Simulate the persisted post-edit state.
      itemRepo.update(item.id, {
        title: 'New Title',
        username: 'bob',
        url: 'https://new.example.com',
        urlMatchMode: 'never',
        notesEncrypted: enc('new notes'),
        otpSecretEncrypted: null,
      });
      customFieldRepo.replaceForItem(item.id, []);

      connState.saveDatabase.mockClear();
      searchMocks.upsertIndexedItem.mockClear();
      auditMocks.recordAuditEvent.mockClear();

      const restored = restoreItemRevision(item.id, revision.id, DEK);

      expect(restored.title).toBe('Original Title');
      expect(restored.username).toBe('alice');
      expect(restored.url).toBe('https://old.example.com');
      expect(restored.urlMatchMode).toBe('exact');
      expect(dec(restored.notesEncrypted)).toBe('old-notes-SECRET');
      // Fresh IV: same plaintext, different ciphertext.
      const restoredNotesCiphertext = Buffer.from(restored.notesEncrypted!);
      expect(restoredNotesCiphertext.equals(originalNotesCiphertext)).toBe(false);
      expect(dec(restored.otpSecretEncrypted)).toBe('JBSWY3DPEHPK3PXP');
      expect(restored.otpPeriod).toBe(30);
      expect(restored.otpDigits).toBe(6);
      expect(restored.otpAlgorithm).toBe('SHA1');

      const fields = customFieldRepo.getByItemId(item.id);
      expect(fields).toHaveLength(1);
      expect(fields[0].label).toBe('API Key');
      expect(fields[0].fieldType).toBe('hidden');
      expect(dec(fields[0].valueEncrypted)).toBe('HIDDEN_FIELD_SECRET');

      // Password and its timestamp are untouched.
      expect(dec(restored.passwordEncrypted)).toBe('keep-me-password');
      expect(restored.passwordUpdatedAt).toBe(originalPasswordUpdatedAt);

      expect(connState.saveDatabase).toHaveBeenCalledTimes(1);
      expect(searchMocks.upsertIndexedItem).toHaveBeenCalledWith(item.id, DEK);
      expect(auditMocks.recordAuditEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: 'item_revision_restored',
          metadata: expect.objectContaining({ itemId: item.id, revisionId: revision.id }),
        }),
      );
    });

    it('clears notes and OTP when restoring a revision that had none', () => {
      const item = createItem('Original', { notes: null });
      const revision = captureItemRevisionBeforeUpdate({
        item,
        payload: { notes: 'added notes' },
        dek: DEK,
        now: 1_000_000,
      })!;

      itemRepo.update(item.id, {
        notesEncrypted: enc('added notes'),
        otpSecretEncrypted: enc('JBSWY3DPEHPK3PXP'),
      });

      const restored = restoreItemRevision(item.id, revision.id, DEK);
      expect(restored.notesEncrypted).toBeNull();
      expect(restored.otpSecretEncrypted).toBeNull();
    });

    it('rejects empty or invalid fields arrays', () => {
      const item = createItem('Original', { notes: 'old' });
      const revision = captureItemRevisionBeforeUpdate({
        item,
        payload: { notes: 'new' },
        dek: DEK,
        now: 1_000_000,
      })!;

      expect(() => restoreItemRevision(item.id, revision.id, DEK, [])).toThrow(
        'No fields selected to restore.',
      );
      expect(() =>
        restoreItemRevision(item.id, revision.id, DEK, ['bogus' as ItemRevisionFieldKey]),
      ).toThrow('No fields selected to restore.');
    });
  });

  describe('clearItemRevisions', () => {
    it('removes only the target item revisions', () => {
      const itemA = createItem('Item A', { notes: 'old a' });
      const itemB = createItem('Item B', { notes: 'old b' });
      captureItemRevisionBeforeUpdate({
        item: itemA,
        payload: { notes: 'new a' },
        dek: DEK,
        now: 1_000_000,
      });
      captureItemRevisionBeforeUpdate({
        item: itemB,
        payload: { notes: 'new b' },
        dek: DEK,
        now: 1_000_000,
      });

      clearItemRevisions(itemA.id);

      expect(listItemRevisions(itemA.id)).toHaveLength(0);
      expect(listItemRevisions(itemB.id)).toHaveLength(1);
    });
  });
});
