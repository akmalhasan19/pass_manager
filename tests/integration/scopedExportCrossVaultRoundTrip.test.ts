import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import initSqlJs, { type Database as SqlJsDatabase } from 'sql.js';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  encryptBuffer,
  encryptString,
} from '@main/crypto/encryption';
import { generateTOTP } from '@main/services/totpService';
import {
  EncryptedJsonImporter,
  inspectEncryptedExport,
} from '@main/import-export/parsers/encryptedJsonParser';

const FTS5_RELATED = /items_fts|fts5/i;

const hoisted = vi.hoisted(() => ({
  activeDb: null as SqlJsDatabase | null,
  activeVaultId: 'vault-a',
  activeKey: null as Buffer | null,
  attachmentsDirs: {} as Record<string, string>,
}));

vi.mock('@main/database/connection', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  return {
    getDatabase: () => hoisted.activeDb,
    isDatabaseOpen: () => hoisted.activeDb !== null,
    getActiveVaultId: () => hoisted.activeVaultId,
    saveDatabase: vi.fn(),
    atomicWriteFile: (target: string, data: Buffer) => {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data);
    },
  };
});

vi.mock('@main/ipc/authHandlers', () => ({
  getMasterKey: () => hoisted.activeKey,
}));

vi.mock('@main/file-system/vaultPathResolver', async () => {
  const path = await import('node:path');
  return {
    resolveVaultAttachmentsDir: (vaultId: string) => hoisted.attachmentsDirs[vaultId],
    resolveAttachmentFilePath: (vaultId: string, storedPath: string) =>
      path.join(hoisted.attachmentsDirs[vaultId], path.basename(storedPath.replace(/\\/g, '/'))),
  };
});

vi.mock('@main/file-system/vaultRegistry', () => ({
  getVaultById: (vaultId: string) => ({
    id: vaultId,
    name: vaultId === 'vault-a' ? 'Vault A' : 'Vault B',
    storageMode: 'portable',
  }),
}));

const { buildPortableExportPayload, serializeEncryptedExportV2 } =
  await import('@main/ipc/exportHandlers');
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

  const schemaPath = join(__dirname, '..', '..', 'src', 'main', 'database', 'schema.sql');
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

describe('Scoped .spm v2 folder export cross-vault round-trip (v0.9.0)', () => {
  let rootDir = '';
  let dbA: SqlJsDatabase;
  let dbB: SqlJsDatabase;
  const dekA = randomBytes(32);
  const dekB = randomBytes(32);

  beforeAll(async () => {
    rootDir = join(tmpdir(), `spm-scoped-cross-vault-${Date.now()}`);
    hoisted.attachmentsDirs['vault-a'] = join(rootDir, 'vault-a', 'attachments');
    hoisted.attachmentsDirs['vault-b'] = join(rootDir, 'vault-b', 'attachments');
    mkdirSync(hoisted.attachmentsDirs['vault-a'], { recursive: true });
    mkdirSync(hoisted.attachmentsDirs['vault-b'], { recursive: true });

    dbA = await createDb();
    dbB = await createDb();
  });

  afterAll(() => {
    dbA?.close();
    dbB?.close();
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('exports only Folder 1 subtree with full fidelity and zero Folder 2 leakage', async () => {
    const passphrase = 'scoped-export-passphrase-2026';
    const totpSecret = 'JBSWY3DPEHPK3PXP';
    const inScopeAttachment = Buffer.from('folder-1-attachment-bytes', 'utf-8');
    const outScopeAttachment = Buffer.from('folder-2-secret-attachment', 'utf-8');

    // --- Seed Vault A: 2 root folders, 1 subfolder, 4 items, 3 tags, 2 attachments ---
    hoisted.activeDb = dbA;
    hoisted.activeVaultId = 'vault-a';
    hoisted.activeKey = dekA;

    const folder1 = folderRepo.create(null, 'Folder One', 'dY"`');
    const subFolder = folderRepo.create(folder1.id, 'Clients', null);
    const folder2 = folderRepo.create(null, 'Folder Two', null);

    const tagShared = tagRepo.create('Shared', '#ef4444');
    const tagScope = tagRepo.create('In Scope', '#22c55e');
    const tagOut = tagRepo.create('Out Of Scope', '#3b82f6');

    // Item 1: in Folder One's subfolder, with TOTP, history, date custom field, attachment.
    const item1 = itemRepo.create(subFolder.id, {
      title: 'Work VPN',
      username: 'alice@work.test',
      passwordEncrypted: encryptString('VaultA!StrongPass#1', dekA) as unknown as ArrayBuffer,
      url: 'https://vpn.work.test',
      notesEncrypted: encryptString('work note stays in scope', dekA) as unknown as ArrayBuffer,
      otpSecretEncrypted: encryptString(totpSecret, dekA) as unknown as ArrayBuffer,
      otpPeriod: 30,
      otpDigits: 6,
      otpAlgorithm: 'SHA1',
    });
    itemRepo.update(item1.id, { isFavorite: true });
    tagRepo.attachToItem(item1.id, tagShared.id);
    tagRepo.attachToItem(item1.id, tagScope.id);
    historyRepo.add(
      item1.id,
      encryptString('OldWorkPass!0', dekA) as unknown as ArrayBuffer,
      Date.now() - 86_400_000,
    );
    customFieldRepo.replaceForItem(item1.id, [
      {
        label: 'Expiry Date',
        fieldType: 'date',
        valueEncrypted: encryptString('2027-06-30', dekA) as unknown as ArrayBuffer,
        sortOrder: 0,
      },
      {
        label: 'API Secret',
        fieldType: 'hidden',
        valueEncrypted: encryptString('scope-hidden-secret', dekA) as unknown as ArrayBuffer,
        sortOrder: 1,
      },
    ]);

    const inScopeDiskName = 'work-in-scope.enc';
    writeFileSync(
      join(hoisted.attachmentsDirs['vault-a'], inScopeDiskName),
      encryptBuffer(inScopeAttachment, dekA),
    );
    fileRepo.create(
      item1.id,
      null,
      'vpn-config.txt',
      'text/plain',
      inScopeAttachment.length,
      inScopeDiskName,
    );

    // Item 2: in subfolder of Folder One.
    const item2 = itemRepo.create(subFolder.id, {
      title: 'Client Portal',
      username: 'bob@client.test',
      passwordEncrypted: encryptString('VaultA!StrongPass#2', dekA) as unknown as ArrayBuffer,
      url: 'https://portal.client.test',
      notesEncrypted: null,
    });
    tagRepo.attachToItem(item2.id, tagScope.id);

    // Items 3 & 4: in Folder Two (out of scope), carrying tagOut / shared tag.
    const item3 = itemRepo.create(folder2.id, {
      title: 'Personal Mail',
      username: 'alice@personal.test',
      passwordEncrypted: encryptString('VaultA!Personal#3', dekA) as unknown as ArrayBuffer,
      url: 'https://mail.personal.test',
      notesEncrypted: encryptString('OUT OF SCOPE NOTE', dekA) as unknown as ArrayBuffer,
    });
    tagRepo.attachToItem(item3.id, tagShared.id);
    tagRepo.attachToItem(item3.id, tagOut.id);
    customFieldRepo.replaceForItem(item3.id, [
      {
        label: 'Expiry Date',
        fieldType: 'date',
        valueEncrypted: encryptString('2027-01-01', dekA) as unknown as ArrayBuffer,
        sortOrder: 0,
      },
    ]);

    const outScopeDiskName = 'personal-out-of-scope.enc';
    writeFileSync(
      join(hoisted.attachmentsDirs['vault-a'], outScopeDiskName),
      encryptBuffer(outScopeAttachment, dekA),
    );
    fileRepo.create(
      item3.id,
      null,
      'personal-secret.txt',
      'text/plain',
      outScopeAttachment.length,
      outScopeDiskName,
    );

    const item4 = itemRepo.create(folder2.id, {
      title: 'Personal Bank',
      username: 'alice@bank.test',
      passwordEncrypted: encryptString('VaultA!Personal#4', dekA) as unknown as ArrayBuffer,
      url: 'https://bank.personal.test',
      notesEncrypted: encryptString('OUT OF SCOPE BANK NOTE', dekA) as unknown as ArrayBuffer,
    });
    tagRepo.attachToItem(item4.id, tagOut.id);

    // --- Export Folder One (with subfolders) from Vault A as .spm v2 ---
    const scope = { type: 'folder' as const, folderId: folder1.id, includeSubfolders: true };
    const exportPayload = buildPortableExportPayload(
      { vaultId: 'vault-a', vaultName: 'Vault A' },
      dekA,
      scope,
    );

    // Scope-level assertions on the plaintext payload before encryption.
    expect(exportPayload.folders.map((f) => f.name).sort()).toEqual(['Clients', 'Folder One']);
    expect(exportPayload.folders.find((f) => f.name === 'Folder One')!.parentId).toBeNull();
    expect(exportPayload.folders.find((f) => f.name === 'Clients')!.parentId).toBe(folder1.id);
    expect(exportPayload.items.map((i) => i.title).sort()).toEqual(['Client Portal', 'Work VPN']);
    expect(exportPayload.tags.map((t) => t.name).sort()).toEqual(['In Scope', 'Shared']);
    expect(exportPayload.attachments.map((a) => a.fileName)).toEqual(['vpn-config.txt']);
    expect(exportPayload.metadata).toMatchObject({
      itemCount: 2,
      folderCount: 2,
      tagCount: 2,
      attachmentCount: 1,
      sourceVaultId: 'vault-a',
      sourceVaultName: 'Vault A',
    });

    const serializedPayload = JSON.stringify(exportPayload);
    expect(serializedPayload).not.toContain('Personal Mail');
    expect(serializedPayload).not.toContain('Personal Bank');
    expect(serializedPayload).not.toContain('Folder Two');
    expect(serializedPayload).not.toContain('Out Of Scope');
    expect(serializedPayload).not.toContain('personal-secret.txt');
    expect(serializedPayload).not.toContain('OUT OF SCOPE');

    const encryptedFile = await serializeEncryptedExportV2(exportPayload, passphrase);
    const serialized = JSON.stringify(encryptedFile);

    // --- Switch to Vault B (brand new DB & different DEK) and import ---
    hoisted.activeDb = dbB;
    hoisted.activeVaultId = 'vault-b';
    hoisted.activeKey = dekB;

    expect(inspectEncryptedExport(serialized)).toEqual({
      formatVersion: 2,
      requiresPassphrase: true,
      kdfAlgorithm: encryptedFile.kdfAlgorithm,
    });

    const importer = new EncryptedJsonImporter();
    const importPayload = await importer.parseAsync(serialized, { passphrase });

    const commitResult = commitImportPayload({
      payload: importPayload,
      resolutionMap: { items: [], globalResolution: 'skip', perItemResolutions: {} },
      key: dekB,
      vaultId: 'vault-b',
    });

    expect(commitResult.importedCount).toBe(2);
    expect(commitResult.foldersCreated).toBe(2);
    expect(commitResult.tagsCreated).toBe(2);
    expect(commitResult.attachmentsImported).toBe(1);

    // --- Verify everything in Vault B: full fidelity in scope, zero leakage ---
    const foldersB = folderRepo.getFlatList();
    expect(foldersB.map((f) => f.name).sort()).toEqual(['Clients', 'Folder One']);
    expect(foldersB.some((f) => f.name === 'Folder Two')).toBe(false);
    const folderOneB = foldersB.find((f) => f.name === 'Folder One')!;
    const clientsB = foldersB.find((f) => f.name === 'Clients')!;
    expect(folderOneB.parentId).toBeNull();
    expect(clientsB.parentId).toBe(folderOneB.id);

    const itemsB = itemRepo.getAll();
    expect(itemsB.map((i) => i.title).sort()).toEqual(['Client Portal', 'Work VPN']);
    expect(itemsB.some((i) => i.title === 'Personal Mail' || i.title === 'Personal Bank')).toBe(
      false,
    );

    const workVpnB = itemsB.find((i) => i.title === 'Work VPN')!;
    const clientPortalB = itemsB.find((i) => i.title === 'Client Portal')!;
    expect(workVpnB.folderId).toBe(clientsB.id);
    expect(clientPortalB.folderId).toBe(clientsB.id);
    expect(workVpnB.isFavorite).toBe(true);

    expect(decryptString(Buffer.from(workVpnB.passwordEncrypted!), dekB)).toBe(
      'VaultA!StrongPass#1',
    );
    expect(decryptString(Buffer.from(workVpnB.notesEncrypted!), dekB)).toBe(
      'work note stays in scope',
    );
    expect(decryptString(Buffer.from(clientPortalB.passwordEncrypted!), dekB)).toBe(
      'VaultA!StrongPass#2',
    );

    // Tags: only referenced in-scope tags; shared tag must not drag Folder 2 data in.
    expect(
      tagRepo
        .getByItem(workVpnB.id)
        .map((t) => t.name)
        .sort(),
    ).toEqual(['In Scope', 'Shared']);
    expect(tagRepo.getByItem(clientPortalB.id).map((t) => t.name)).toEqual(['In Scope']);
    const allTagNamesB = tagRepo
      .getAll()
      .map((t) => t.name)
      .sort();
    expect(allTagNamesB).toEqual(['In Scope', 'Shared']);

    // TOTP, password history, custom fields (including date field type).
    const secretB = decryptString(Buffer.from(workVpnB.otpSecretEncrypted!), dekB);
    expect(secretB).toBe(totpSecret);
    expect(
      generateTOTP(secretB, {
        secret: secretB,
        period: workVpnB.otpPeriod,
        digits: workVpnB.otpDigits,
        algorithm: workVpnB.otpAlgorithm,
      }),
    ).toBe(
      generateTOTP(totpSecret, {
        secret: totpSecret,
        period: 30,
        digits: 6,
        algorithm: 'SHA1',
      }),
    );

    const historyB = historyRepo.getByItemId(workVpnB.id);
    expect(historyB).toHaveLength(1);
    expect(decryptString(Buffer.from(historyB[0].passwordEncrypted), dekB)).toBe('OldWorkPass!0');

    const fieldsB = customFieldRepo.getByItemId(workVpnB.id);
    expect(fieldsB.map((f) => ({ label: f.label, fieldType: f.fieldType }))).toEqual([
      { label: 'Expiry Date', fieldType: 'date' },
      { label: 'API Secret', fieldType: 'hidden' },
    ]);
    expect(decryptString(Buffer.from(fieldsB[0].valueEncrypted), dekB)).toBe('2027-06-30');
    expect(decryptString(Buffer.from(fieldsB[1].valueEncrypted), dekB)).toBe('scope-hidden-secret');

    // Attachments: only the in-scope attachment exists and decrypts under DEK B.
    const [attB] = fileRepo.getByItem(workVpnB.id);
    expect(attB.fileName).toBe('vpn-config.txt');
    const attDiskPathB = join(hoisted.attachmentsDirs['vault-b'], attB.storagePath);
    expect(existsSync(attDiskPathB)).toBe(true);
    const decryptedAttB = decryptAES256GCM(deserializeEncrypted(readFileSync(attDiskPathB)), dekB);
    expect(decryptedAttB.toString('utf-8')).toBe('folder-1-attachment-bytes');

    const attRows = hoisted.activeDb!.exec('SELECT file_name FROM attachments')[0]?.values ?? [];
    expect(attRows).toHaveLength(1);
    expect(attRows[0][0]).toBe('vpn-config.txt');
  });

  it('exports only selected items via items scope (minimal folders/tags/attachments)', async () => {
    const passphrase = 'scoped-items-passphrase-2026';

    // Re-seed fresh DBs for this scenario.
    dbA.close();
    dbB.close();
    rmSync(rootDir, { recursive: true, force: true });
    mkdirSync(hoisted.attachmentsDirs['vault-a'], { recursive: true });
    mkdirSync(hoisted.attachmentsDirs['vault-b'], { recursive: true });
    dbA = await createDb();
    dbB = await createDb();

    hoisted.activeDb = dbA;
    hoisted.activeVaultId = 'vault-a';
    hoisted.activeKey = dekA;

    const folderA = folderRepo.create(null, 'Alpha', null);
    const folderSub = folderRepo.create(folderA.id, 'Alpha Sub', null);
    const folderB = folderRepo.create(null, 'Beta', null);

    const tag1 = tagRepo.create('One', '#ef4444');
    const tag2 = tagRepo.create('Two', '#22c55e');
    const tag3 = tagRepo.create('Three', '#3b82f6');

    const selected = itemRepo.create(folderSub.id, {
      title: 'Selected Item',
      username: 'selected@test',
      passwordEncrypted: encryptString('Selected!Pass1', dekA) as unknown as ArrayBuffer,
      url: 'https://selected.test',
      notesEncrypted: null,
    });
    tagRepo.attachToItem(selected.id, tag1.id);
    tagRepo.attachToItem(selected.id, tag2.id);

    const other = itemRepo.create(folderB.id, {
      title: 'Unselected Item',
      username: 'other@test',
      passwordEncrypted: encryptString('Other!Pass2', dekA) as unknown as ArrayBuffer,
      url: 'https://other.test',
      notesEncrypted: null,
    });
    tagRepo.attachToItem(other.id, tag3.id);

    const attDisk = 'selected.enc';
    const attBytes = Buffer.from('selected-item-bytes', 'utf-8');
    writeFileSync(join(hoisted.attachmentsDirs['vault-a'], attDisk), encryptBuffer(attBytes, dekA));
    fileRepo.create(selected.id, null, 'selected.txt', 'text/plain', attBytes.length, attDisk);

    const exportPayload = buildPortableExportPayload(
      { vaultId: 'vault-a', vaultName: 'Vault A' },
      dekA,
      { type: 'items', itemIds: [selected.id] },
    );

    expect(exportPayload.folders.map((f) => f.name)).toEqual(['Alpha Sub']);
    // Unselected folder is re-rooted to null in the export payload.
    expect(exportPayload.folders[0].parentId).toBeNull();
    expect(exportPayload.items.map((i) => i.title)).toEqual(['Selected Item']);
    expect(exportPayload.tags.map((t) => t.name).sort()).toEqual(['One', 'Two']);
    expect(exportPayload.attachments.map((a) => a.fileName)).toEqual(['selected.txt']);

    const encryptedFile = await serializeEncryptedExportV2(exportPayload, passphrase);
    const serialized = JSON.stringify(encryptedFile);

    hoisted.activeDb = dbB;
    hoisted.activeVaultId = 'vault-b';
    hoisted.activeKey = dekB;

    const importer = new EncryptedJsonImporter();
    const importPayload = await importer.parseAsync(serialized, { passphrase });
    const commitResult = commitImportPayload({
      payload: importPayload,
      resolutionMap: { items: [], globalResolution: 'skip', perItemResolutions: {} },
      key: dekB,
      vaultId: 'vault-b',
    });

    expect(commitResult.importedCount).toBe(1);
    expect(commitResult.foldersCreated).toBe(1);
    expect(commitResult.tagsCreated).toBe(2);
    expect(commitResult.attachmentsImported).toBe(1);

    const itemsB = itemRepo.getAll();
    expect(itemsB.map((i) => i.title)).toEqual(['Selected Item']);
    const foldersB = folderRepo.getFlatList();
    expect(foldersB.map((f) => f.name)).toEqual(['Alpha Sub']);
    expect(foldersB[0].parentId).toBeNull();
    expect(
      tagRepo
        .getAll()
        .map((t) => t.name)
        .sort(),
    ).toEqual(['One', 'Two']);
    expect(decryptString(Buffer.from(itemsB[0].passwordEncrypted!), dekB)).toBe('Selected!Pass1');

    const [attB] = fileRepo.getByItem(itemsB[0].id);
    expect(attB.fileName).toBe('selected.txt');
    const attPathB = join(hoisted.attachmentsDirs['vault-b'], attB.storagePath);
    expect(
      decryptAES256GCM(deserializeEncrypted(readFileSync(attPathB)), dekB).toString('utf-8'),
    ).toBe('selected-item-bytes');
  });
});
