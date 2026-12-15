import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import { SEARCH_INDEX_LIMITS } from '@shared/constants';
import {
  initializeSqlJs,
  openDatabaseForVault,
  closeDatabase,
  saveDatabase,
  getDatabase,
} from '@main/database/connection';
import { runSchema } from '@main/database/migrations';
import { createVaultMetadata } from '@main/file-system/storageManager';
import { readVaultAuthMetadata, writeVaultAuthMetadata } from '@main/file-system/vaultAuthStorage';
import { invalidateRegistryCache } from '@main/file-system/vaultRegistry';
import { FolderRepository } from '@main/database/repositories/FolderRepository';
import { ItemRepository } from '@main/database/repositories/ItemRepository';
import { CustomFieldRepository } from '@main/database/repositories/CustomFieldRepository';
import { PasswordHistoryRepository } from '@main/database/repositories/PasswordHistoryRepository';
import { TrashRepository } from '@main/database/repositories/TrashRepository';
import { FileAttachmentRepository } from '@main/database/repositories/FileAttachmentRepository';
import {
  registerAuthHandlers,
  unlockVault,
  lockCurrentVault,
  getMasterKey,
  clearKeys,
} from '@main/ipc/authHandlers';
import {
  encryptString,
  decryptString,
  encryptAES256GCM,
  decryptAES256GCM,
} from '@main/crypto/encryption';
import { deriveMasterKey, hashKeyForVerification } from '@main/crypto/keyDerivation';
import { secureClear } from '@shared/secureMemory';
import { clearSearchIndex } from '@main/services/searchIndexService';
import type { KdfParams } from '@shared/types';

/**
 * Fase 6 / Sub-Task 6.1.1 — Envelope & Full-DB upgrade end-to-end:
 * a legacy v2 vault (Argon2id flat KDF, no DEK slot, plaintext SQLite)
 * unlocks, auto-upgrades to v3 (masterKeySlot) + SPDB, and every category
 * of data (item password, OTP secret, password history, custom fields,
 * trash payload, file attachment) survives the upgrade AND a subsequent
 * master-password change (DEK unchanged → 0 re-encryption).
 */

const testDataDir = join(process.cwd(), 'test-data', 'envelope-full-db');
const LEGACY_PASSWORD = 'Legacy!Master2024';
const NEW_PASSWORD = 'Br4ndNew!Passw0rd2026';
const ITEM_PASSWORD = 'bank-passw0rd-value';
const OLD_ITEM_PASSWORD = 'previous-bank-passw0rd';
const OTP_SECRET = 'JBSWY3DPEHPK3PXP';
const ATTACHMENT_PLAINTEXT = Buffer.from('legacy-attachment-bytes', 'utf-8');

const ipcHandlers = new Map<string, (_event: unknown, ...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => {
      if (name === 'userData') return testDataDir;
      if (name === 'appPath') return process.cwd();
      throw new Error(`Unexpected Electron path request: ${name}`);
    },
    getAppPath: () => process.cwd(),
  },
  ipcMain: {
    handle: (channel: string, handler: (_event: unknown, ...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, handler);
    },
    on: vi.fn(),
    once: vi.fn(),
    removeHandler: vi.fn(),
    removeAllListeners: vi.fn(),
  },
  dialog: {
    showOpenDialog: vi.fn(),
    showSaveDialog: vi.fn(),
  },
  BrowserWindow: {
    getFocusedWindow: vi.fn(() => null),
    getAllWindows: vi.fn(() => []),
    getAll: vi.fn(() => []),
  },
  shell: {
    showItemInFolder: vi.fn(),
  },
}));

async function invokeIpc<T>(channel: string, ...args: unknown[]): Promise<T> {
  const handler = ipcHandlers.get(channel);
  if (!handler) throw new Error(`No IPC handler registered for channel: ${channel}`);
  return handler(null, ...args) as T;
}

interface IpcResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
}

const folderRepo = new FolderRepository();
const itemRepo = new ItemRepository();
const customFieldRepo = new CustomFieldRepository();
const historyRepo = new PasswordHistoryRepository();
const trashRepo = new TrashRepository();
const attachmentRepo = new FileAttachmentRepository();

function enc(value: string, key: Buffer): ArrayBuffer {
  return encryptString(value, key) as unknown as ArrayBuffer;
}

/** Mirrors fileHandlers.ts encryptFileData framing for attachment seeds. */
function encryptFileData(plaintext: Buffer, key: Buffer): Buffer {
  const encrypted = encryptAES256GCM(plaintext, key);
  const ivLength = Buffer.alloc(1, encrypted.iv.length);
  const tagLength = Buffer.alloc(1, encrypted.tag.length);
  return Buffer.concat([ivLength, tagLength, encrypted.iv, encrypted.tag, encrypted.ciphertext]);
}

function decryptFileData(blob: Buffer, key: Buffer): Buffer {
  const ivLength = blob[0];
  const tagLength = blob[1];
  const iv = Buffer.from(blob.subarray(2, 2 + ivLength));
  const tag = Buffer.from(blob.subarray(2 + ivLength, 2 + ivLength + tagLength));
  const ciphertext = Buffer.from(blob.subarray(2 + ivLength + tagLength));
  return decryptAES256GCM({ iv, tag, ciphertext }, key);
}

function resetTestData(): void {
  try {
    closeDatabase();
  } catch {
    // Ignore close errors during cleanup
  }
  clearKeys();
  clearSearchIndex();
  invalidateRegistryCache();
  if (existsSync(testDataDir)) {
    rmSync(testDataDir, { recursive: true, force: true });
  }
  mkdirSync(testDataDir, { recursive: true });
}

describe('Envelope & Full-DB upgrade (Fase 6.1.1)', () => {
  beforeAll(async () => {
    await initializeSqlJs();
    registerAuthHandlers();
  });

  afterAll(() => {
    try {
      closeDatabase();
    } catch {
      // Ignore cleanup errors
    }
    clearKeys();
    clearSearchIndex();
  });

  beforeEach(() => {
    resetTestData();
  });

  it('upgrades a legacy v2 vault to v3 + SPDB on unlock and preserves all data across password change', async () => {
    // --- Fabricate a legacy v2 vault: flat Argon2id KDF (no DEK slot),
    // plaintext SQLite file, field encryption directly with the legacy key.
    const vault = createVaultMetadata({ name: 'Legacy Vault' });
    const salt = randomBytes(32);
    const kdfParams: KdfParams = {
      algorithm: 'argon2id',
      memoryCost: 47104,
      timeCost: 1,
      parallelism: 1,
    };
    const legacyKey = await deriveMasterKey(LEGACY_PASSWORD, salt, kdfParams);
    try {
      writeVaultAuthMetadata(vault.id, {
        salt,
        kdfAlgorithm: 'argon2id',
        kdfIterations: 1,
        kdfMemory: 47104,
        kdfParallelism: 1,
        verificationHash: hashKeyForVerification(legacyKey),
        createdAt: Date.now(),
        kdfParams,
        kdfVersion: 1,
      });

      openDatabaseForVault(vault.id);
      runSchema(getDatabase());

      const folder = folderRepo.create(null, 'Legacy Folder');
      const passwordEncrypted = enc(ITEM_PASSWORD, legacyKey);
      const notesEncrypted = enc('Legacy recovery notes', legacyKey);
      const otpSecretEncrypted = enc(OTP_SECRET, legacyKey);
      const item = itemRepo.create(folder.id, {
        title: 'Legacy Bank',
        username: 'legacy@bank.example',
        passwordEncrypted,
        url: 'https://bank.example.com',
        notesEncrypted,
        otpSecretEncrypted,
        otpPeriod: 30,
        otpDigits: 6,
        otpAlgorithm: 'SHA1',
      });
      secureClear(passwordEncrypted as unknown as Buffer);
      secureClear(notesEncrypted as unknown as Buffer);
      secureClear(otpSecretEncrypted as unknown as Buffer);

      const oldPasswordEncrypted = enc(OLD_ITEM_PASSWORD, legacyKey);
      historyRepo.add(item.id, oldPasswordEncrypted, Date.now() - 1000);
      secureClear(oldPasswordEncrypted as unknown as Buffer);

      const hostValue = enc('legacy-db.internal', legacyKey);
      const pinValue = enc('987654', legacyKey);
      try {
        customFieldRepo.replaceForItem(item.id, [
          { label: 'Host', fieldType: 'text', valueEncrypted: hostValue, sortOrder: 0 },
          { label: 'Vault PIN', fieldType: 'hidden', valueEncrypted: pinValue, sortOrder: 1 },
        ]);
      } finally {
        secureClear(hostValue as unknown as Buffer);
        secureClear(pinValue as unknown as Buffer);
      }

      const trashPayload = enc(JSON.stringify({ title: 'Trashed Legacy Item' }), legacyKey);
      trashRepo.add('item', 'trashed-legacy-item', folder.id, trashPayload);
      secureClear(trashPayload as unknown as Buffer);

      const attachmentsDir = join(testDataDir, 'attachments', vault.id);
      mkdirSync(attachmentsDir, { recursive: true });
      const storagePath = join(attachmentsDir, 'legacy-note.enc');
      writeFileSync(storagePath, encryptFileData(ATTACHMENT_PLAINTEXT, legacyKey));
      const attachment = attachmentRepo.create(
        item.id,
        null,
        'legacy-note.txt',
        'text/plain',
        ATTACHMENT_PLAINTEXT.length,
        storagePath,
      );

      saveDatabase();
      closeDatabase();

      // Legacy at-rest state: plaintext SQLite, no envelope slot.
      const legacyDbBytes = readFileSync(vault.databasePath);
      expect(legacyDbBytes.subarray(0, 15).toString('utf-8')).toBe('SQLite format 3');
      expect(readVaultAuthMetadata(vault.id).masterKeySlot).toBeUndefined();

      // --- Unlock: auto-upgrade (envelope slot + SPDB) must happen.
      const unlockResult = await unlockVault(vault.id, LEGACY_PASSWORD);
      expect(unlockResult.success).toBe(true);

      const upgradedAuth = readVaultAuthMetadata(vault.id);
      expect(upgradedAuth.masterKeySlot).toBeDefined();
      expect(upgradedAuth.migratedAt).toBeDefined();

      const upgradedDbBytes = readFileSync(vault.databasePath);
      expect(upgradedDbBytes.subarray(0, 4).toString('utf-8')).toBe('SPDB');
      // No plaintext metadata at rest after upgrade.
      expect(upgradedDbBytes.includes(Buffer.from('Legacy Bank'))).toBe(false);
      expect(upgradedDbBytes.includes(Buffer.from('legacy@bank.example'))).toBe(false);
      expect(upgradedDbBytes.includes(Buffer.from(LEGACY_PASSWORD))).toBe(false);

      const verifyAllReadable = (): void => {
        const dek = getMasterKey();
        expect(dek).not.toBeNull();
        const key = dek!;

        const readItem = itemRepo.getById(item.id);
        expect(readItem).not.toBeNull();
        expect(decryptString(Buffer.from(readItem!.passwordEncrypted!), key)).toBe(ITEM_PASSWORD);
        expect(decryptString(Buffer.from(readItem!.otpSecretEncrypted!), key)).toBe(OTP_SECRET);
        expect(readItem!.otpPeriod).toBe(30);

        const history = historyRepo.getByItemId(item.id);
        expect(history).toHaveLength(1);
        expect(decryptString(Buffer.from(history[0].passwordEncrypted), key)).toBe(
          OLD_ITEM_PASSWORD,
        );

        const fields = customFieldRepo.getByItemId(item.id);
        expect(fields).toHaveLength(2);
        const hostField = fields.find((f) => f.label === 'Host')!;
        const pinField = fields.find((f) => f.label === 'Vault PIN')!;
        expect(decryptString(Buffer.from(hostField.valueEncrypted), key)).toBe(
          'legacy-db.internal',
        );
        expect(decryptString(Buffer.from(pinField.valueEncrypted), key)).toBe('987654');

        const trashEntry = trashRepo.getAll().find((e) => e.originalId === 'trashed-legacy-item');
        expect(trashEntry).toBeDefined();
        const trashPlain = decryptString(Buffer.from(trashEntry!.dataEncrypted!), key);
        expect(JSON.parse(trashPlain).title).toBe('Trashed Legacy Item');

        const attachmentRow = attachmentRepo.getById(attachment.id);
        expect(attachmentRow).not.toBeNull();
        const decryptedAttachment = decryptFileData(readFileSync(attachmentRow!.storagePath), key);
        expect(decryptedAttachment.equals(ATTACHMENT_PLAINTEXT)).toBe(true);
      };

      verifyAllReadable();

      // --- Change master password: envelope re-wrap only (DEK unchanged).
      const changeResult = await invokeIpc<IpcResult>(IPC_CHANNELS.AUTH_CHANGE_PASSWORD, {
        oldPassword: LEGACY_PASSWORD,
        newPassword: NEW_PASSWORD,
        vaultId: vault.id,
      });
      expect(changeResult.success).toBe(true);

      verifyAllReadable();

      // --- Old password rejected, new password unlocks; data still intact.
      lockCurrentVault();
      const oldUnlock = await unlockVault(vault.id, LEGACY_PASSWORD);
      expect(oldUnlock.success).toBe(false);

      const newUnlock = await unlockVault(vault.id, NEW_PASSWORD);
      expect(newUnlock.success).toBe(true);

      verifyAllReadable();

      // Sanity: search-index limits constant exists (guards accidental edits).
      expect(SEARCH_INDEX_LIMITS.MAX_RESULTS).toBe(30);
    } finally {
      secureClear(legacyKey);
    }
  }, 120_000);
});
