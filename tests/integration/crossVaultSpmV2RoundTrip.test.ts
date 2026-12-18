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

describe('Cross-vault .spm v2 round-trip integration', () => {
  let rootDir = '';
  let dbA: SqlJsDatabase;
  let dbB: SqlJsDatabase;
  const dekA = randomBytes(32);
  const dekB = randomBytes(32);

  beforeAll(async () => {
    rootDir = join(tmpdir(), `spm-cross-vault-${Date.now()}`);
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

  it('exports from Vault A and imports into Vault B (different DEK) with full fidelity and identical TOTP', async () => {
    const passphrase = 'cross-vault-export-passphrase-2026';
    const totpSecret = 'JBSWY3DPEHPK3PXP';
    const attachmentContent = Buffer.from('recovery-codes-for-vault-a', 'utf-8');

    // --- Seed Vault A ---
    hoisted.activeDb = dbA;
    hoisted.activeVaultId = 'vault-a';
    hoisted.activeKey = dekA;

    const rootFolder = folderRepo.create(null, 'Finance', '💳');
    const subFolder = folderRepo.create(rootFolder.id, 'Banking', '🏦');
    const tag = tagRepo.create('Critical', '#ef4444');

    const itemA = itemRepo.create(subFolder.id, {
      title: 'Acme Bank',
      username: 'alice@acme.org',
      passwordEncrypted: encryptString('VaultA!StrongPass', dekA) as unknown as ArrayBuffer,
      url: 'https://bank.acme.org',
      notesEncrypted: encryptString(
        'PIN note inside encrypted notes',
        dekA,
      ) as unknown as ArrayBuffer,
      otpSecretEncrypted: encryptString(totpSecret, dekA) as unknown as ArrayBuffer,
      otpPeriod: 30,
      otpDigits: 6,
      otpAlgorithm: 'SHA1',
    });
    itemRepo.update(itemA.id, { isFavorite: true });
    tagRepo.attachToItem(itemA.id, tag.id);
    historyRepo.add(
      itemA.id,
      encryptString('PreviousBankPass1!', dekA) as unknown as ArrayBuffer,
      Date.now() - 86_400_000,
    );
    customFieldRepo.replaceForItem(itemA.id, [
      {
        label: 'Routing Number',
        fieldType: 'hidden',
        valueEncrypted: encryptString('021000021', dekA) as unknown as ArrayBuffer,
        sortOrder: 0,
      },
    ]);

    const attFileName = 'bank-codes.enc';
    const attDiskPathA = join(hoisted.attachmentsDirs['vault-a'], attFileName);
    writeFileSync(attDiskPathA, encryptBuffer(attachmentContent, dekA));
    fileRepo.create(
      itemA.id,
      null,
      'recovery.txt',
      'text/plain',
      attachmentContent.length,
      attFileName,
    );

    // --- Export from Vault A as .spm v2 ---
    const exportPayload = buildPortableExportPayload(
      { vaultId: 'vault-a', vaultName: 'Vault A' },
      dekA,
    );
    const encryptedFile = await serializeEncryptedExportV2(exportPayload, passphrase);
    const serialized = JSON.stringify(encryptedFile);

    // --- Switch to Vault B (brand new DB & completely different DEK) ---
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

    expect(commitResult.importedCount).toBe(1);
    expect(commitResult.foldersCreated).toBe(2);
    expect(commitResult.tagsCreated).toBe(1);
    expect(commitResult.attachmentsImported).toBe(1);

    // --- Verify everything in Vault B decrypts under DEK B ---
    const foldersB = folderRepo.getFlatList();
    const financeB = foldersB.find((f) => f.name === 'Finance')!;
    const bankingB = foldersB.find((f) => f.name === 'Banking')!;
    expect(bankingB.parentId).toBe(financeB.id);

    const [itemB] = itemRepo.getAll();
    expect(itemB.folderId).toBe(bankingB.id);
    expect(itemB.isFavorite).toBe(true);
    expect(decryptString(Buffer.from(itemB.passwordEncrypted!), dekB)).toBe('VaultA!StrongPass');
    expect(decryptString(Buffer.from(itemB.notesEncrypted!), dekB)).toBe(
      'PIN note inside encrypted notes',
    );
    expect(tagRepo.getByItem(itemB.id).map((t) => t.name)).toEqual(['Critical']);

    // Verify TOTP code matches between Vault A secret and Vault B decrypted secret.
    const secretB = decryptString(Buffer.from(itemB.otpSecretEncrypted!), dekB);
    expect(secretB).toBe(totpSecret);
    expect(
      generateTOTP(secretB, {
        secret: secretB,
        period: itemB.otpPeriod,
        digits: itemB.otpDigits,
        algorithm: itemB.otpAlgorithm,
      }),
    ).toBe(
      generateTOTP(totpSecret, {
        secret: totpSecret,
        period: 30,
        digits: 6,
        algorithm: 'SHA1',
      }),
    );

    const historyB = historyRepo.getByItemId(itemB.id);
    expect(historyB).toHaveLength(1);
    expect(decryptString(Buffer.from(historyB[0].passwordEncrypted), dekB)).toBe(
      'PreviousBankPass1!',
    );

    const fieldsB = customFieldRepo.getByItemId(itemB.id);
    expect(fieldsB).toHaveLength(1);
    expect(fieldsB[0].label).toBe('Routing Number');
    expect(decryptString(Buffer.from(fieldsB[0].valueEncrypted), dekB)).toBe('021000021');

    const [attB] = fileRepo.getByItem(itemB.id);
    expect(attB.fileName).toBe('recovery.txt');
    const attDiskPathB = join(hoisted.attachmentsDirs['vault-b'], attB.storagePath);
    expect(existsSync(attDiskPathB)).toBe(true);
    const decryptedAttB = decryptAES256GCM(deserializeEncrypted(readFileSync(attDiskPathB)), dekB);
    expect(decryptedAttB.toString('utf-8')).toBe('recovery-codes-for-vault-a');
  });
});
