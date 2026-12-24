import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildSearchIndex,
  clearSearchIndex,
  querySearchIndex,
  refreshIndexedFolderPaths,
  updateIndexedItemAttachments,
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
import { FileAttachmentRepository } from '../../../src/main/database/repositories/FileAttachmentRepository';
import { encryptString } from '../../../src/main/crypto/encryption';
import { secureClear } from '../../../src/shared/secureMemory';
import type { Folder, Item } from '../../../src/shared/types';

const testDataDir = join(process.cwd(), 'test-data', 'search-index-operators');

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
const DAY_MS = 24 * 60 * 60 * 1000;

const folderRepo = new FolderRepository();
const itemRepo = new ItemRepository();
const customFieldRepo = new CustomFieldRepository();
const tagRepo = new TagRepository();
const attachmentRepo = new FileAttachmentRepository();

let rootFolder: Folder;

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

function createItem(folderId: string, data: Parameters<ItemRepository['create']>[1]): Item {
  return itemRepo.create(folderId, data);
}

function seedVaultItem(): {
  item: Item;
  passwordEncrypted: ArrayBuffer;
  otpSecretEncrypted: ArrayBuffer;
  notesEncrypted: ArrayBuffer;
  hiddenValueEncrypted: ArrayBuffer;
} {
  const passwordEncrypted = enc('Sup3rSecretValue!');
  const otpSecretEncrypted = enc('JBSWY3DPEHPK3PXP');
  const notesEncrypted = enc(
    '<p>Quarterly checklist <span data-secret="true">maskedsecretxyz</span> onboarding</p>',
  );
  const item = createItem(rootFolder.id, {
    title: 'GitHub Production',
    username: 'dev@acme.com',
    passwordEncrypted,
    url: 'https://github.com/acme',
    notesEncrypted,
    otpSecretEncrypted,
  });

  const hostValue = enc('db01.internal');
  const hiddenValueEncrypted = enc('hidden-token-xyz');
  try {
    customFieldRepo.replaceForItem(item.id, [
      { label: 'Host', fieldType: 'text', valueEncrypted: hostValue, sortOrder: 0 },
      {
        label: 'API Secret',
        fieldType: 'hidden',
        valueEncrypted: hiddenValueEncrypted,
        sortOrder: 1,
      },
    ]);
  } finally {
    secureClear(hostValue as unknown as Buffer);
  }

  const workTag = tagRepo.create('work');
  tagRepo.attachToItem(item.id, workTag.id);

  return { item, passwordEncrypted, otpSecretEncrypted, notesEncrypted, hiddenValueEncrypted };
}

function ids(results: ReturnType<typeof querySearchIndex>): string[] {
  return results.map((result) => result.id);
}

describe('searchIndexService structured operators', () => {
  beforeAll(async () => {
    await initializeSqlJs();
  });

  beforeEach(() => {
    resetTestData();
    const vault = createVaultMetadata({ name: 'Search Operators Vault' });
    migrateVaultDatabase(vault.id, dek);
    openDatabaseForVault(vault.id, dek);
    rootFolder = folderRepo.create(null, 'Main');
  });

  afterAll(() => {
    try {
      closeDatabase();
    } catch {
      // Ignore cleanup errors
    }
    clearSearchIndex();
  });

  describe('tag: operator', () => {
    it('filters by tag case-insensitive substring and supports negation', async () => {
      const workTag = tagRepo.create('Work');
      const financeTag = tagRepo.create('Finance');
      const a = createItem(rootFolder.id, { title: 'A' });
      const b = createItem(rootFolder.id, { title: 'B' });
      tagRepo.attachToItem(a.id, workTag.id);
      tagRepo.attachToItem(b.id, financeTag.id);
      await buildSearchIndex(dek);

      expect(ids(querySearchIndex('tag:work'))).toEqual([a.id]);
      expect(ids(querySearchIndex('tag:WORK'))).toEqual([a.id]);
      expect(ids(querySearchIndex('tag:fin'))).toEqual([b.id]);
      expect(ids(querySearchIndex('-tag:work'))).toEqual([b.id]);
      expect(ids(querySearchIndex('tag:work tag:finance'))).toEqual([]);
    });

    it('combines tag: with free text', async () => {
      const workTag = tagRepo.create('work');
      const a = createItem(rootFolder.id, { title: 'Alpha Bank' });
      const b = createItem(rootFolder.id, { title: 'Alpha Mail' });
      tagRepo.attachToItem(a.id, workTag.id);
      await buildSearchIndex(dek);

      expect(ids(querySearchIndex('tag:work alpha'))).toEqual([a.id]);
      expect(ids(querySearchIndex('tag:work alpha mail'))).toEqual([]);
      expect(ids(querySearchIndex('tag:work alpha'))).not.toContain(b.id);
    });
  });

  describe('in: operator', () => {
    it('matches folder name, hierarchical path and quoted spaces', async () => {
      const workApps = folderRepo.create(rootFolder.id, 'Work Apps');
      const cloud = folderRepo.create(workApps.id, 'Cloud');
      const nested = createItem(cloud.id, { title: 'AWS Console' });
      const home = createItem(rootFolder.id, { title: 'Personal Mail' });
      await buildSearchIndex(dek);

      expect(ids(querySearchIndex('in:"Work Apps"'))).toEqual([nested.id]);
      expect(ids(querySearchIndex('in:cloud'))).toEqual([nested.id]);
      expect(ids(querySearchIndex('in:"work apps/cloud"'))).toEqual([nested.id]);
      expect(ids(querySearchIndex('in:main')).sort()).toEqual([nested.id, home.id].sort());
      expect(ids(querySearchIndex('-in:cloud'))).toEqual([home.id]);
    });

    it('refreshIndexedFolderPaths updates matches after rename', async () => {
      const folderA = folderRepo.create(rootFolder.id, 'Old Name');
      const item = createItem(folderA.id, { title: 'Item' });
      await buildSearchIndex(dek);
      expect(ids(querySearchIndex('in:old'))).toEqual([item.id]);

      folderRepo.update(folderA.id, { name: 'New Name' });
      refreshIndexedFolderPaths();

      expect(querySearchIndex('in:old')).toEqual([]);
      expect(ids(querySearchIndex('in:new'))).toEqual([item.id]);
    });
  });

  describe('has: operator', () => {
    it('supports 2fa, notes, attachments, fields, password and negation', async () => {
      const login = seedVaultItem();
      const empty = createItem(rootFolder.id, { title: 'Bare Item' });
      const withAttachment = createItem(rootFolder.id, { title: 'Attached' });
      attachmentRepo.create(
        withAttachment.id,
        null,
        'doc.pdf',
        'application/pdf',
        10,
        '/tmp/doc.enc',
      );
      const withUrlField = createItem(rootFolder.id, { title: 'Custom URL' });
      const urlValue = enc('https://custom.example.org/path');
      try {
        customFieldRepo.replaceForItem(withUrlField.id, [
          { label: 'Portal', fieldType: 'url', valueEncrypted: urlValue, sortOrder: 0 },
        ]);
      } finally {
        secureClear(urlValue as unknown as Buffer);
      }
      await buildSearchIndex(dek);

      expect(ids(querySearchIndex('has:2fa'))).toEqual([login.item.id]);
      expect(ids(querySearchIndex('has:notes'))).toEqual([login.item.id]);
      expect(ids(querySearchIndex('has:password'))).toContain(login.item.id);
      expect(ids(querySearchIndex('has:password'))).not.toContain(empty.id);
      expect(ids(querySearchIndex('has:attachments'))).toEqual([withAttachment.id]);
      expect(ids(querySearchIndex('has:fields')).sort()).toEqual(
        [login.item.id, withUrlField.id].sort(),
      );
      expect(ids(querySearchIndex('-has:password')).sort()).toEqual(
        [empty.id, withAttachment.id, withUrlField.id].sort(),
      );
      expect(ids(querySearchIndex('-has:attachments has:password'))).toEqual([login.item.id]);
      expect(ids(querySearchIndex('has:2fa -has:notes'))).toEqual([]);

      secureClear(login.passwordEncrypted as unknown as Buffer);
      secureClear(login.otpSecretEncrypted as unknown as Buffer);
      secureClear(login.notesEncrypted as unknown as Buffer);
      secureClear(login.hiddenValueEncrypted as unknown as Buffer);
    });

    it('updateIndexedItemAttachments updates has:attachments without rebuilding', async () => {
      const item = createItem(rootFolder.id, { title: 'Attachment Toggle' });
      await buildSearchIndex(dek);
      expect(querySearchIndex('has:attachments')).toEqual([]);

      attachmentRepo.create(item.id, null, 'a.txt', 'text/plain', 1, '/tmp/a.enc');
      updateIndexedItemAttachments(item.id, true);
      expect(ids(querySearchIndex('has:attachments'))).toEqual([item.id]);

      updateIndexedItemAttachments(item.id, false);
      expect(querySearchIndex('has:attachments')).toEqual([]);
    });
  });

  describe('is: operator', () => {
    it('supports is:fav / is:favorite and negation', async () => {
      const fav = createItem(rootFolder.id, { title: 'Favorite' });
      const plain = createItem(rootFolder.id, { title: 'Plain' });
      itemRepo.update(fav.id, { isFavorite: true });
      await buildSearchIndex(dek);

      expect(ids(querySearchIndex('is:fav'))).toEqual([fav.id]);
      expect(ids(querySearchIndex('is:favorite'))).toEqual([fav.id]);
      expect(ids(querySearchIndex('-is:fav'))).toEqual([plain.id]);
    });

    it('supports is:dormant with settings threshold and safe exclusions', async () => {
      const db = getDatabase();
      db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('dormantAccountDays', '90')");

      const oldLogin = seedVaultItem();
      const recentLogin = createItem(rootFolder.id, {
        title: 'Recent Login',
        passwordEncrypted: enc('recent-password'),
      });
      const oldNonLogin = createItem(rootFolder.id, { title: 'Old Note' });
      const oldUsedRecently = createItem(rootFolder.id, {
        title: 'Old But Used',
        passwordEncrypted: enc('old-used-password'),
      });

      const now = Date.now();
      const oldTimestamp = now - 200 * DAY_MS;
      db.run('UPDATE items SET created_at = ?, last_used_at = NULL WHERE id = ?', [
        oldTimestamp,
        oldLogin.item.id,
      ]);
      db.run('UPDATE items SET created_at = ?, last_used_at = NULL WHERE id = ?', [
        oldTimestamp,
        oldNonLogin.id,
      ]);
      db.run('UPDATE items SET created_at = ?, last_used_at = ? WHERE id = ?', [
        oldTimestamp,
        now - 5 * DAY_MS,
        oldUsedRecently.id,
      ]);
      db.run('UPDATE items SET created_at = ?, last_used_at = NULL WHERE id = ?', [
        now - 5 * DAY_MS,
        recentLogin.id,
      ]);

      await buildSearchIndex(dek);

      expect(ids(querySearchIndex('is:dormant'))).toEqual([oldLogin.item.id]);
      expect(ids(querySearchIndex('-is:dormant'))).not.toContain(oldLogin.item.id);
      expect(ids(querySearchIndex('-is:dormant'))).toContain(recentLogin.id);
      expect(ids(querySearchIndex('-is:dormant'))).toContain(oldNonLogin.id);
      expect(ids(querySearchIndex('-is:dormant'))).toContain(oldUsedRecently.id);

      secureClear(oldLogin.passwordEncrypted as unknown as Buffer);
      secureClear(oldLogin.otpSecretEncrypted as unknown as Buffer);
      secureClear(oldLogin.notesEncrypted as unknown as Buffer);
      secureClear(oldLogin.hiddenValueEncrypted as unknown as Buffer);
    });
  });

  describe('url: operator', () => {
    it('matches main URL and custom URL fields, with negation', async () => {
      const main = createItem(rootFolder.id, { title: 'Main', url: 'https://github.com/acme' });
      const custom = createItem(rootFolder.id, { title: 'Custom', url: 'https://unrelated.test' });
      const urlValue = enc('https://portal.example.org/login');
      try {
        customFieldRepo.replaceForItem(custom.id, [
          { label: 'Portal', fieldType: 'url', valueEncrypted: urlValue, sortOrder: 0 },
        ]);
      } finally {
        secureClear(urlValue as unknown as Buffer);
      }
      const none = createItem(rootFolder.id, { title: 'No URL' });
      await buildSearchIndex(dek);

      expect(ids(querySearchIndex('url:github.com'))).toEqual([main.id]);
      expect(ids(querySearchIndex('url:portal.example.org'))).toEqual([custom.id]);
      expect(ids(querySearchIndex('-url:github.com')).sort()).toEqual([custom.id, none.id].sort());
    });
  });

  describe('operator-only ranking and combinations', () => {
    it('ranks by favorite, usage boost, then title for operator-only queries', async () => {
      const favorite = createItem(rootFolder.id, {
        title: 'Bravo',
        passwordEncrypted: enc('p1'),
      });
      const used = createItem(rootFolder.id, {
        title: 'Charlie',
        passwordEncrypted: enc('p2'),
      });
      const plain = createItem(rootFolder.id, {
        title: 'Alpha',
        passwordEncrypted: enc('p3'),
      });
      itemRepo.update(favorite.id, { isFavorite: true });
      getDatabase().run('UPDATE items SET use_count = ?, last_used_at = ? WHERE id = ?', [
        10,
        Date.now(),
        used.id,
      ]);
      await buildSearchIndex(dek);

      expect(ids(querySearchIndex('has:password'))).toEqual([favorite.id, used.id, plain.id]);
      expect(ids(querySearchIndex('has:password', { limit: 2 }))).toEqual([favorite.id, used.id]);
      expect(querySearchIndex('has:password')[0].matchedIn).toBeUndefined();
    });

    it('applies AND across all operators alongside free-text scoring', async () => {
      const workTag = tagRepo.create('work');
      const targets = folderRepo.create(rootFolder.id, 'Targets');
      const match = createItem(targets.id, {
        title: 'Bank Portal',
        url: 'https://bank.example.com',
        passwordEncrypted: enc('pw'),
        otpSecretEncrypted: enc('otp'),
      });
      const noOtp = createItem(targets.id, {
        title: 'Bank Legacy',
        url: 'https://bank.example.com',
        passwordEncrypted: enc('pw'),
      });
      const wrongFolder = createItem(rootFolder.id, {
        title: 'Bank Portal',
        url: 'https://bank.example.com',
        passwordEncrypted: enc('pw'),
        otpSecretEncrypted: enc('otp'),
      });
      for (const item of [match, noOtp, wrongFolder]) {
        tagRepo.attachToItem(item.id, workTag.id);
      }
      await buildSearchIndex(dek);

      expect(ids(querySearchIndex('tag:work in:targets has:2fa has:password is:fav'))).toEqual([]);
      itemRepo.update(match.id, { isFavorite: true });
      await buildSearchIndex(dek);
      expect(
        ids(querySearchIndex('tag:work in:targets has:2fa has:password is:fav url:bank')),
      ).toEqual([match.id]);
      expect(ids(querySearchIndex('tag:work in:targets bank portal'))).toEqual([match.id]);
      expect(ids(querySearchIndex('tag:work in:targets bank portal'))).not.toContain(noOtp.id);
      expect(ids(querySearchIndex('tag:work in:targets bank portal'))).not.toContain(
        wrongFolder.id,
      );
    });
  });

  describe('zero-secret leakage', () => {
    it('never matches secrets through operators, free text, or snippets', async () => {
      const seeded = seedVaultItem();
      await buildSearchIndex(dek);

      expect(querySearchIndex('Sup3rSecretValue!')).toEqual([]);
      expect(querySearchIndex('has:Sup3rSecretValue')).toEqual([]);
      expect(querySearchIndex('tag:Sup3rSecretValue')).toEqual([]);
      expect(querySearchIndex('url:JBSWY3DPEHPK3PXP')).toEqual([]);
      expect(querySearchIndex('maskedsecretxyz')).toEqual([]);
      expect(querySearchIndex('hidden-token-xyz')).toEqual([]);
      expect(querySearchIndex('has:secret')).toEqual([]);

      const notesResults = querySearchIndex('has:notes');
      expect(ids(notesResults)).toEqual([seeded.item.id]);
      expect(notesResults[0].matchSnippet ?? '').not.toContain('maskedsecretxyz');

      const fieldResults = querySearchIndex('has:fields');
      expect(ids(fieldResults)).toEqual([seeded.item.id]);
      expect(fieldResults[0].matchSnippet ?? '').not.toContain('hidden-token-xyz');

      secureClear(seeded.passwordEncrypted as unknown as Buffer);
      secureClear(seeded.otpSecretEncrypted as unknown as Buffer);
      secureClear(seeded.notesEncrypted as unknown as Buffer);
      secureClear(seeded.hiddenValueEncrypted as unknown as Buffer);
    });
  });
});
