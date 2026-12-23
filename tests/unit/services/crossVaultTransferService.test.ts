import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Database as SqlJsDatabase } from 'sql.js';
import { createIsolatedTestDatabase } from '../../helpers/testDatabase';

const mocks = vi.hoisted(() => ({
  sourceDb: null as SqlJsDatabase | null,
  targetDb: null as SqlJsDatabase | null,
  activeVaultId: 'vault-source',
  open: true,
  targetVault: {
    id: 'vault-target',
    name: 'Target Vault',
    databasePath: '',
    storageMode: 'managed' as 'managed' | 'portable',
  },
  authResult: { ok: true, dek: Buffer.alloc(32, 7) } as
    | { ok: true; dek: Buffer }
    | {
        ok: false;
        code: string;
        error: string;
        retryAfterMs?: number;
        throttled?: boolean;
        failedAttempts?: number;
      },
  resolvedAttachmentPath: null as string | null,
  targetAttachmentsDir: '',
  ephemeralClose: vi.fn(),
  saveDatabase: vi.fn(),
  atomicWriteFile: vi.fn(),
  encryptDatabaseBlob: vi.fn(() => Buffer.from('ENCRYPTED_TARGET_DB')),
  openEphemeralDiskDatabase: vi.fn(),
}));

vi.mock('@main/database/connection', () => ({
  getDatabase: () => mocks.sourceDb,
  getActiveVaultId: () => mocks.activeVaultId,
  isDatabaseOpen: () => mocks.open,
  saveDatabase: (...args: unknown[]) => mocks.saveDatabase(...args),
  openEphemeralDiskDatabase: (...args: unknown[]) => {
    mocks.openEphemeralDiskDatabase(...args);
    return {
      database: mocks.targetDb,
      close: (...closeArgs: unknown[]) => mocks.ephemeralClose(...closeArgs),
    };
  },
  encryptDatabaseBlob: (...args: unknown[]) => mocks.encryptDatabaseBlob(...args),
  atomicWriteFile: (...args: unknown[]) => mocks.atomicWriteFile(...args),
}));

vi.mock('@main/database/migrations', () => ({
  runMigrations: vi.fn(),
}));

vi.mock('@main/ipc/authHandlers', () => ({
  unwrapNonActiveVaultDek: vi.fn(async () => mocks.authResult),
}));

vi.mock('@main/file-system/vaultRegistry', () => ({
  getVaultById: vi.fn((id: string) => (id === mocks.targetVault.id ? mocks.targetVault : null)),
}));

vi.mock('@main/services/autoBackupService', () => ({
  createVaultSnapshot: vi.fn(),
}));

vi.mock('@main/services/auditLogService', () => ({
  recordAuditEvent: vi.fn(),
}));

vi.mock('@main/services/searchIndexService', () => ({
  removeIndexedItem: vi.fn(),
}));

vi.mock('@main/ipc/fileHandlers', () => ({
  secureOverwriteAndUnlink: vi.fn(),
  resolveAttachmentStoragePath: vi.fn(() => mocks.resolvedAttachmentPath),
}));

vi.mock('@main/file-system/vaultPathResolver', () => ({
  resolveVaultAttachmentsDir: vi.fn(() => mocks.targetAttachmentsDir),
}));

import {
  inspectTransferTarget,
  executeCrossVaultTransfer,
  CrossVaultTransferError,
} from '@main/services/crossVaultTransferService';
import { ItemRepository } from '@main/database/repositories/ItemRepository';
import { FolderRepository } from '@main/database/repositories/FolderRepository';
import { TagRepository } from '@main/database/repositories/TagRepository';
import { CustomFieldRepository } from '@main/database/repositories/CustomFieldRepository';
import { PasswordHistoryRepository } from '@main/database/repositories/PasswordHistoryRepository';
import { FileAttachmentRepository } from '@main/database/repositories/FileAttachmentRepository';
import { TrashRepository } from '@main/database/repositories/TrashRepository';
import { encryptString, decryptString, encryptAES256GCM } from '@main/crypto/encryption';
import { recordAuditEvent } from '@main/services/auditLogService';
import { removeIndexedItem } from '@main/services/searchIndexService';
import { secureOverwriteAndUnlink } from '@main/ipc/fileHandlers';
import { createVaultSnapshot } from '@main/services/autoBackupService';

const SOURCE_DEK = Buffer.alloc(32, 11);
const TARGET_DEK = Buffer.alloc(32, 22);
const SOURCE_VAULT_ID = 'vault-source';
const TARGET_VAULT_ID = 'vault-target';
const tmpRoot = join(process.cwd(), 'test-data', 'cross-vault-transfer-unit');

const itemRepo = new ItemRepository();
const folderRepo = new FolderRepository();
const tagRepo = new TagRepository();
const customFieldRepo = new CustomFieldRepository();
const historyRepo = new PasswordHistoryRepository();
const attachmentRepo = new FileAttachmentRepository();
const trashRepo = new TrashRepository();

function encString(value: string, key: Buffer): ArrayBuffer {
  return encryptString(value, key) as unknown as ArrayBuffer;
}

function queryRows(
  db: SqlJsDatabase,
  sql: string,
  params: unknown[] = [],
): Record<string, unknown>[] {
  const stmt = db.prepare(sql);
  stmt.bind(params);
  const rows: Record<string, unknown>[] = [];
  try {
    while (stmt.step()) rows.push(stmt.getAsObject());
  } finally {
    stmt.free();
  }
  return rows;
}

function buildAttachmentFileBlob(plaintext: Buffer, key: Buffer): Buffer {
  const encrypted = encryptAES256GCM(plaintext, key);
  const ivLength = Buffer.alloc(1, encrypted.iv.length);
  const tagLength = Buffer.alloc(1, encrypted.tag.length);
  return Buffer.concat([ivLength, tagLength, encrypted.iv, encrypted.tag, encrypted.ciphertext]);
}

describe('crossVaultTransferService (v0.16.0)', () => {
  let sourceDb: SqlJsDatabase;
  let targetDb: SqlJsDatabase;
  let sourceFolderId: string;
  let targetDbPath: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    rmSync(tmpRoot, { recursive: true, force: true });
    mkdirSync(tmpRoot, { recursive: true });

    sourceDb = await createIsolatedTestDatabase();
    targetDb = await createIsolatedTestDatabase();
    mocks.sourceDb = sourceDb;
    mocks.targetDb = targetDb;
    mocks.activeVaultId = SOURCE_VAULT_ID;
    mocks.open = true;
    mocks.authResult = { ok: true, dek: TARGET_DEK };
    mocks.resolvedAttachmentPath = null;
    mocks.targetAttachmentsDir = join(tmpRoot, 'target-attachments');

    targetDbPath = join(tmpRoot, 'target.db');
    writeFileSync(targetDbPath, 'placeholder');
    mocks.targetVault = {
      id: TARGET_VAULT_ID,
      name: 'Target Vault',
      databasePath: targetDbPath,
      storageMode: 'managed',
    };
    mocks.atomicWriteFile.mockImplementation((filePath: string, data: Buffer) => {
      writeFileSync(filePath, data);
    });

    sourceFolderId = folderRepo.create(null, 'Source Accounts').id;
  });

  afterEach(() => {
    try {
      sourceDb.close();
    } catch {
      /* ignore */
    }
    try {
      targetDb.close();
    } catch {
      /* ignore */
    }
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  function expectTransferError(
    fn: () => Promise<unknown>,
    code: string,
  ): Promise<CrossVaultTransferError> {
    return fn().then(
      () => {
        throw new Error('Expected transfer to fail');
      },
      (error: unknown) => {
        expect(error).toBeInstanceOf(CrossVaultTransferError);
        expect((error as CrossVaultTransferError).code).toBe(code);
        return error as CrossVaultTransferError;
      },
    );
  }

  describe('validation & target inspection', () => {
    it('rejects invalid transfer requests before touching the target vault', async () => {
      await expectTransferError(
        () => executeCrossVaultTransfer(null as never, SOURCE_VAULT_ID, SOURCE_DEK),
        'VALIDATION',
      );
      await expectTransferError(
        () =>
          executeCrossVaultTransfer(
            {
              targetVaultId: SOURCE_VAULT_ID,
              masterPassword: 'pw',
              itemIds: ['item-1'],
              mode: 'copy',
            } as never,
            SOURCE_VAULT_ID,
            SOURCE_DEK,
          ),
        'VALIDATION',
      );
      await expectTransferError(
        () =>
          executeCrossVaultTransfer(
            {
              targetVaultId: TARGET_VAULT_ID,
              masterPassword: 'pw',
              itemIds: [],
              mode: 'copy',
            } as never,
            SOURCE_VAULT_ID,
            SOURCE_DEK,
          ),
        'VALIDATION',
      );
      await expectTransferError(
        () =>
          executeCrossVaultTransfer(
            {
              targetVaultId: TARGET_VAULT_ID,
              masterPassword: 'pw',
              itemIds: ['item-1', 'item-1'],
              mode: 'copy',
            } as never,
            SOURCE_VAULT_ID,
            SOURCE_DEK,
          ),
        'VALIDATION',
      );
      await expectTransferError(
        () =>
          executeCrossVaultTransfer(
            {
              targetVaultId: TARGET_VAULT_ID,
              masterPassword: 'pw',
              itemIds: ['missing-item'],
              mode: 'copy',
            } as never,
            SOURCE_VAULT_ID,
            SOURCE_DEK,
          ),
        'VALIDATION',
      );
      await expectTransferError(
        () =>
          executeCrossVaultTransfer(
            {
              targetVaultId: TARGET_VAULT_ID,
              masterPassword: 'pw',
              itemIds: [itemRepo.create(sourceFolderId, { title: 'One' }).id],
              mode: 'teleport',
            } as never,
            SOURCE_VAULT_ID,
            SOURCE_DEK,
          ),
        'VALIDATION',
      );
      await expectTransferError(
        () =>
          executeCrossVaultTransfer(
            {
              targetVaultId: TARGET_VAULT_ID,
              masterPassword: 'pw',
              itemIds: [itemRepo.create(sourceFolderId, { title: 'Two' }).id],
              mode: 'copy',
            } as never,
            'other-active-vault',
            SOURCE_DEK,
          ),
        'VAULT_UNAVAILABLE',
      );
      expect(mocks.openEphemeralDiskDatabase).not.toHaveBeenCalled();
      expect(recordAuditEvent).not.toHaveBeenCalled();
    });

    it('inspectTransferTarget validates the target vault and lists its folders', async () => {
      await expectTransferError(
        () =>
          inspectTransferTarget(
            { targetVaultId: '', masterPassword: 'pw' } as never,
            SOURCE_VAULT_ID,
          ),
        'VALIDATION',
      );
      await expectTransferError(
        () =>
          inspectTransferTarget(
            { targetVaultId: SOURCE_VAULT_ID, masterPassword: 'pw' } as never,
            SOURCE_VAULT_ID,
          ),
        'VALIDATION',
      );
      await expectTransferError(
        () =>
          inspectTransferTarget(
            { targetVaultId: 'unknown', masterPassword: 'pw' } as never,
            SOURCE_VAULT_ID,
          ),
        'VAULT_UNAVAILABLE',
      );

      targetDb.run(
        "INSERT INTO folders (id, parent_id, name, emoji, created_at, updated_at, sort_order) VALUES ('f1', NULL, 'Work', '💼', 1, 1, 0)",
      );
      targetDb.run(
        "INSERT INTO folders (id, parent_id, name, emoji, created_at, updated_at, sort_order) VALUES ('f2', NULL, 'Personal', NULL, 2, 2, 1)",
      );

      const result = await inspectTransferTarget(
        { targetVaultId: TARGET_VAULT_ID, masterPassword: 'pw', keyfilePath: 'kf' } as never,
        SOURCE_VAULT_ID,
      );

      expect(result).toEqual({
        targetVaultId: TARGET_VAULT_ID,
        targetVaultName: 'Target Vault',
        folders: [
          { id: 'f1', parentId: null, name: 'Work', emoji: '💼' },
          { id: 'f2', parentId: null, name: 'Personal', emoji: null },
        ],
      });
      expect(mocks.ephemeralClose).toHaveBeenCalledTimes(1);
    });

    it('maps target auth failures to typed error codes', async () => {
      mocks.authResult = {
        ok: false,
        code: 'KEYFILE_REQUIRED',
        error: 'Keyfile required',
      };
      await expectTransferError(
        () =>
          inspectTransferTarget(
            { targetVaultId: TARGET_VAULT_ID, masterPassword: 'pw' } as never,
            SOURCE_VAULT_ID,
          ),
        'KEYFILE_REQUIRED',
      );

      mocks.authResult = {
        ok: false,
        code: 'THROTTLED',
        error: 'Too many attempts',
        retryAfterMs: 30_000,
        throttled: true,
        failedAttempts: 5,
      };
      const throttled = await expectTransferError(
        () =>
          executeCrossVaultTransfer(
            {
              targetVaultId: TARGET_VAULT_ID,
              masterPassword: 'wrong',
              itemIds: [itemRepo.create(sourceFolderId, { title: 'Auth Target' }).id],
              mode: 'copy',
            } as never,
            SOURCE_VAULT_ID,
            SOURCE_DEK,
          ),
        'THROTTLED',
      );
      expect(throttled.retryAfterMs).toBe(30_000);
      expect(throttled.failedAttempts).toBe(5);

      mocks.authResult = { ok: false, code: 'INVALID_CREDENTIALS', error: 'Wrong password' };
      await expectTransferError(
        () =>
          executeCrossVaultTransfer(
            {
              targetVaultId: TARGET_VAULT_ID,
              masterPassword: 'wrong',
              itemIds: [itemRepo.create(sourceFolderId, { title: 'Auth Target 2' }).id],
              mode: 'copy',
            } as never,
            SOURCE_VAULT_ID,
            SOURCE_DEK,
          ),
        'INVALID_CREDENTIALS',
      );
      expect(mocks.openEphemeralDiskDatabase).not.toHaveBeenCalled();
    });
  });

  describe('copy mode', () => {
    it('re-encrypts with fresh IVs, resets usage, dedups tags, writes both audits and zeroes the target DEK', async () => {
      const password = 'SourcePassword!123';
      const notes = '<p>Source notes</p>';
      const otp = 'JBSWY3DPEHPK3PXP';
      const item = itemRepo.create(sourceFolderId, {
        title: 'Primary Login',
        username: 'alice@example.com',
        passwordEncrypted: encString(password, SOURCE_DEK),
        url: 'https://example.com',
        urlMatchMode: 'host',
        notesEncrypted: encString(notes, SOURCE_DEK),
        emoji: '🔐',
        otpSecretEncrypted: encString(otp, SOURCE_DEK),
      });
      sourceDb.run(
        'UPDATE items SET is_favorite = 1, last_used_at = 12345, use_count = 9 WHERE id = ?',
        [item.id],
      );

      const customValue = 'custom-secret-value';
      customFieldRepo.replaceForItem(item.id, [
        {
          label: 'Account ID',
          fieldType: 'text',
          valueEncrypted: encString(customValue, SOURCE_DEK),
          sortOrder: 0,
        },
      ]);
      const historyValue = 'OldPassword#1';
      historyRepo.add(item.id, encString(historyValue, SOURCE_DEK), 1111);

      const workTag = tagRepo.create('Work', '#ff0000');
      tagRepo.attachToItem(item.id, workTag.id);
      const newTag = tagRepo.create('Finance');
      tagRepo.attachToItem(item.id, newTag.id);

      // Target already has a tag "work" (different case) that must be reused.
      targetDb.run(
        "INSERT INTO tags (id, name, color) VALUES ('target-work-tag', 'work', '#00ff00')",
      );

      const targetDek = Buffer.alloc(32, 44);
      const expectedTargetKey = Buffer.from(targetDek);
      mocks.authResult = { ok: true, dek: targetDek };
      const sourcePasswordBlobBefore = Buffer.from(item.passwordEncrypted as ArrayBuffer);

      const result = await executeCrossVaultTransfer(
        {
          targetVaultId: TARGET_VAULT_ID,
          masterPassword: 'correct',
          itemIds: [item.id],
          mode: 'copy',
          targetFolderId: null,
          includeAttachments: false,
          includePasswordHistory: true,
        } as never,
        SOURCE_VAULT_ID,
        SOURCE_DEK,
      );

      expect(result.mode).toBe('copy');
      expect(result.transferredCount).toBe(1);
      expect(result.trashedSourceIds).toEqual([]);

      const folderRows = queryRows(targetDb, 'SELECT id, name FROM folders');
      expect(folderRows).toHaveLength(1);
      expect(folderRows[0].name).toBe('Transferred Items');
      expect(result.targetFolderId).toBe(folderRows[0].id);

      const targetItems = queryRows(targetDb, 'SELECT * FROM items');
      expect(targetItems).toHaveLength(1);
      const targetItem = targetItems[0];
      expect(targetItem.title).toBe('Primary Login');
      expect(targetItem.username).toBe('alice@example.com');
      expect(targetItem.url_match_mode).toBe('host');
      expect(targetItem.is_favorite).toBe(1);
      expect(targetItem.last_used_at).toBeNull();
      expect(targetItem.use_count).toBe(0);
      expect(targetItem.folder_id).toBe(folderRows[0].id);

      // Fresh IV: ciphertext differs, but decrypts to the same plaintext with the target DEK.
      const targetPasswordBlob = Buffer.from(targetItem.password_encrypted as Uint8Array);
      expect(targetPasswordBlob.equals(sourcePasswordBlobBefore)).toBe(false);
      expect(decryptString(targetPasswordBlob, expectedTargetKey)).toBe(password);
      expect(
        decryptString(Buffer.from(targetItem.notes_encrypted as Uint8Array), expectedTargetKey),
      ).toBe(notes);
      expect(
        decryptString(Buffer.from(targetItem.otp_secret as Uint8Array), expectedTargetKey),
      ).toBe(otp);

      const targetFields = queryRows(targetDb, 'SELECT * FROM item_custom_fields');
      expect(targetFields).toHaveLength(1);
      expect(targetFields[0].label).toBe('Account ID');
      expect(
        decryptString(
          Buffer.from(targetFields[0].value_encrypted as Uint8Array),
          expectedTargetKey,
        ),
      ).toBe(customValue);

      const targetHistory = queryRows(targetDb, 'SELECT * FROM item_password_history');
      expect(targetHistory).toHaveLength(1);
      expect(
        decryptString(
          Buffer.from(targetHistory[0].password_encrypted as Uint8Array),
          expectedTargetKey,
        ),
      ).toBe(historyValue);

      // Case-insensitive dedup: existing "work" tag reused, "Finance" created once.
      const targetTags = queryRows(targetDb, 'SELECT id, name FROM tags ORDER BY name');
      expect(targetTags.map((t) => t.name)).toEqual(['Finance', 'work']);
      const targetItemTags = queryRows(targetDb, 'SELECT tag_id FROM item_tags');
      expect(targetItemTags.map((t) => t.tag_id).sort()).toEqual(
        ['target-work-tag', targetTags[0].id as string].sort(),
      );

      const targetAudit = queryRows(targetDb, 'SELECT * FROM security_audit_log');
      expect(targetAudit).toHaveLength(1);
      expect(targetAudit[0].event_type).toBe('items_transferred_in');
      expect(JSON.parse(targetAudit[0].metadata_json as string)).toEqual({
        transferredCount: 1,
        transferMode: 'copy',
        sourceVaultId: SOURCE_VAULT_ID,
        targetVaultId: TARGET_VAULT_ID,
      });

      expect(recordAuditEvent).toHaveBeenCalledWith({
        eventType: 'items_transferred_out',
        severity: 'info',
        source: 'desktop',
        metadata: {
          transferredCount: 1,
          transferMode: 'copy',
          targetVaultId: TARGET_VAULT_ID,
          sourceVaultId: SOURCE_VAULT_ID,
        },
      });
      expect(mocks.saveDatabase).toHaveBeenCalledTimes(1);
      expect(removeIndexedItem).not.toHaveBeenCalled();
      expect(createVaultSnapshot).toHaveBeenCalledWith(TARGET_VAULT_ID, 'pre_conflict');

      // DB export/write happened with derived key; target DEK buffer wiped in finally.
      expect(mocks.openEphemeralDiskDatabase).toHaveBeenCalledWith(
        targetDbPath,
        targetDek,
        TARGET_VAULT_ID,
      );
      expect(mocks.encryptDatabaseBlob).toHaveBeenCalledTimes(1);
      expect(mocks.atomicWriteFile.mock.calls.some(([filePath]) => filePath === targetDbPath)).toBe(
        true,
      );
      expect(readFileSync(targetDbPath, 'utf-8')).toBe('ENCRYPTED_TARGET_DB');
      expect(mocks.ephemeralClose).toHaveBeenCalledTimes(1);
      expect(targetDek.every((byte) => byte === 0)).toBe(true);
      // Source item is left intact in copy mode.
      expect(itemRepo.getById(item.id)).not.toBeNull();
    });

    it('omits password history when includePasswordHistory is false and reuses an existing target folder', async () => {
      const item = itemRepo.create(sourceFolderId, {
        title: 'No History',
        passwordEncrypted: encString('pw-value', SOURCE_DEK),
      });
      historyRepo.add(item.id, encString('old-pw', SOURCE_DEK), 1000);
      targetDb.run(
        "INSERT INTO folders (id, parent_id, name, emoji, created_at, updated_at, sort_order) VALUES ('existing-transfer-folder', NULL, 'Transferred Items', NULL, 1, 1, 0)",
      );

      const targetDek = Buffer.alloc(32, 55);
      mocks.authResult = { ok: true, dek: targetDek };

      const result = await executeCrossVaultTransfer(
        {
          targetVaultId: TARGET_VAULT_ID,
          masterPassword: 'correct',
          itemIds: [item.id],
          mode: 'copy',
          targetFolderId: null,
          includeAttachments: false,
          includePasswordHistory: false,
        } as never,
        SOURCE_VAULT_ID,
        SOURCE_DEK,
      );

      expect(result.targetFolderId).toBe('existing-transfer-folder');
      expect(queryRows(targetDb, 'SELECT * FROM folders')).toHaveLength(1);
      expect(queryRows(targetDb, 'SELECT * FROM item_password_history')).toHaveLength(0);
    });

    it('copies attachments with re-encryption and writes them to the target attachments dir', async () => {
      const item = itemRepo.create(sourceFolderId, { title: 'With Attachment' });
      const plaintext = Buffer.from('attachment-content-v0.16');
      const sourceAttachmentPath = join(tmpRoot, 'source-attachment.enc');
      writeFileSync(sourceAttachmentPath, buildAttachmentFileBlob(plaintext, SOURCE_DEK));
      mocks.resolvedAttachmentPath = sourceAttachmentPath;
      attachmentRepo.create(
        item.id,
        null,
        'report.pdf',
        'application/pdf',
        plaintext.length,
        'report.pdf.enc',
      );

      const targetDek = Buffer.alloc(32, 66);
      const expectedTargetKey = Buffer.from(targetDek);
      mocks.authResult = { ok: true, dek: targetDek };

      const result = await executeCrossVaultTransfer(
        {
          targetVaultId: TARGET_VAULT_ID,
          masterPassword: 'correct',
          itemIds: [item.id],
          mode: 'copy',
          targetFolderId: null,
          includeAttachments: true,
          includePasswordHistory: false,
        } as never,
        SOURCE_VAULT_ID,
        SOURCE_DEK,
      );

      expect(result.copiedAttachmentCount).toBe(1);
      const rows = queryRows(targetDb, 'SELECT * FROM attachments');
      expect(rows).toHaveLength(1);
      expect(rows[0].file_name).toBe('report.pdf');
      expect(rows[0].mime_type).toBe('application/pdf');
      const storedPath = rows[0].storage_path as string;
      expect(storedPath.startsWith(mocks.targetAttachmentsDir)).toBe(true);
      expect(existsSync(storedPath)).toBe(true);

      // Verify the re-encrypted file decrypts with the target DEK.
      const blob = readFileSync(storedPath);
      const ivLen = blob.readUInt8(0);
      const tagLen = blob.readUInt8(1);
      const iv = blob.subarray(2, 2 + ivLen);
      const tag = blob.subarray(2 + ivLen, 2 + ivLen + tagLen);
      const ciphertext = blob.subarray(2 + ivLen + tagLen);
      const { decryptAES256GCM } = await import('@main/crypto/encryption');
      expect(decryptAES256GCM({ ciphertext, iv, tag }, expectedTargetKey).toString('utf-8')).toBe(
        plaintext.toString('utf-8'),
      );
    });

    it('rolls back written attachments and does not commit when the target transaction fails', async () => {
      const item = itemRepo.create(sourceFolderId, { title: 'Rollback Item' });
      const sourceAttachmentPath = join(tmpRoot, 'source-rollback.enc');
      writeFileSync(
        sourceAttachmentPath,
        buildAttachmentFileBlob(Buffer.from('rollback-data'), SOURCE_DEK),
      );
      mocks.resolvedAttachmentPath = sourceAttachmentPath;
      attachmentRepo.create(item.id, null, 'rollback.txt', 'text/plain', 13, 'rollback.txt.enc');

      // Force the target transaction to fail after the attachment is written.
      targetDb.run(
        "CREATE TRIGGER fail_transfer_audit BEFORE INSERT ON security_audit_log BEGIN SELECT RAISE(ABORT, 'audit failed'); END",
      );

      const targetDek = Buffer.alloc(32, 77);
      mocks.authResult = { ok: true, dek: targetDek };

      await expect(
        executeCrossVaultTransfer(
          {
            targetVaultId: TARGET_VAULT_ID,
            masterPassword: 'correct',
            itemIds: [item.id],
            mode: 'copy',
            targetFolderId: null,
            includeAttachments: true,
            includePasswordHistory: false,
          } as never,
          SOURCE_VAULT_ID,
          SOURCE_DEK,
        ),
      ).rejects.toThrow(/audit failed/);

      // Attachment file was written inside the tx, then wiped on rollback.
      const attachmentWrite = mocks.atomicWriteFile.mock.calls.find(
        ([filePath]) => filePath !== targetDbPath,
      );
      expect(attachmentWrite).toBeDefined();
      expect(secureOverwriteAndUnlink).toHaveBeenCalledWith(attachmentWrite![0]);
      // Target DB was never exported/written and rows were rolled back.
      expect(mocks.atomicWriteFile).not.toHaveBeenCalledWith(targetDbPath, expect.anything());
      expect(mocks.saveDatabase).not.toHaveBeenCalled();
      expect(recordAuditEvent).not.toHaveBeenCalled();
      expect(queryRows(targetDb, 'SELECT * FROM items')).toHaveLength(0);
      expect(queryRows(targetDb, 'SELECT * FROM attachments')).toHaveLength(0);
      expect(queryRows(targetDb, 'SELECT * FROM security_audit_log')).toHaveLength(0);
      expect(targetDek.every((byte) => byte === 0)).toBe(true);
      expect(mocks.ephemeralClose).toHaveBeenCalledTimes(1);
    });

    it('rejects a missing explicit target folder and rolls back', async () => {
      const item = itemRepo.create(sourceFolderId, {
        title: 'Bad Target Folder',
        passwordEncrypted: encString('pw', SOURCE_DEK),
      });
      const targetDek = Buffer.alloc(32, 88);
      mocks.authResult = { ok: true, dek: targetDek };

      await expectTransferError(
        () =>
          executeCrossVaultTransfer(
            {
              targetVaultId: TARGET_VAULT_ID,
              masterPassword: 'correct',
              itemIds: [item.id],
              mode: 'copy',
              targetFolderId: 'missing-folder',
            } as never,
            SOURCE_VAULT_ID,
            SOURCE_DEK,
          ),
        'VALIDATION',
      );
      expect(queryRows(targetDb, 'SELECT * FROM items')).toHaveLength(0);
      expect(mocks.atomicWriteFile).not.toHaveBeenCalled();
      expect(targetDek.every((byte) => byte === 0)).toBe(true);
    });
  });

  describe('move mode', () => {
    it('copies to target, moves source items to Trash, records audit and refreshes the search index', async () => {
      const item = itemRepo.create(sourceFolderId, {
        title: 'Move Me',
        passwordEncrypted: encString('move-pw', SOURCE_DEK),
        notesEncrypted: encString('<p>move notes</p>', SOURCE_DEK),
      });
      const tag = tagRepo.create('Movable');
      tagRepo.attachToItem(item.id, tag.id);
      customFieldRepo.replaceForItem(item.id, [
        {
          label: 'Code',
          fieldType: 'text',
          valueEncrypted: encString('1234', SOURCE_DEK),
          sortOrder: 0,
        },
      ]);

      const targetDek = Buffer.alloc(32, 99);
      mocks.authResult = { ok: true, dek: targetDek };

      const result = await executeCrossVaultTransfer(
        {
          targetVaultId: TARGET_VAULT_ID,
          masterPassword: 'correct',
          itemIds: [item.id],
          mode: 'move',
          targetFolderId: null,
          includeAttachments: false,
          includePasswordHistory: false,
        } as never,
        SOURCE_VAULT_ID,
        SOURCE_DEK,
      );

      expect(result.mode).toBe('move');
      expect(result.transferredCount).toBe(1);
      expect(result.trashedSourceIds).toEqual([item.id]);
      expect(queryRows(targetDb, 'SELECT * FROM items')).toHaveLength(1);

      // Source item removed and serialized into Trash with encrypted payload.
      expect(itemRepo.getById(item.id)).toBeNull();
      const trashEntries = trashRepo.getAll();
      expect(trashEntries).toHaveLength(1);
      expect(trashEntries[0].originalType).toBe('item');
      expect(trashEntries[0].originalId).toBe(item.id);
      const trashPayload = JSON.parse(
        decryptString(Buffer.from(trashEntries[0].dataEncrypted), SOURCE_DEK),
      );
      expect(trashPayload.title).toBe('Move Me');
      expect(trashPayload.tags).toEqual([tag.id]);
      expect(trashPayload.customFields).toHaveLength(1);
      expect(trashPayload.customFields[0].label).toBe('Code');

      expect(removeIndexedItem).toHaveBeenCalledWith(item.id);
      expect(recordAuditEvent).toHaveBeenCalledWith({
        eventType: 'items_transferred_out',
        severity: 'info',
        source: 'desktop',
        metadata: {
          transferredCount: 1,
          transferMode: 'move',
          targetVaultId: TARGET_VAULT_ID,
          sourceVaultId: SOURCE_VAULT_ID,
        },
      });
      expect(mocks.saveDatabase).toHaveBeenCalledTimes(1);
      expect(targetDek.every((byte) => byte === 0)).toBe(true);
    });
  });
});
