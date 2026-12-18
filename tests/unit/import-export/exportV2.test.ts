import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { randomBytes } from 'node:crypto';
import * as secureMemory from '@shared/secureMemory';
import { EXPORT_V2 } from '@shared/constants';
import { EXPORT_MAGIC, type ExportPayload, type ExportPayloadV2 } from '@shared/types';
import {
  getSupportedFormatVersions,
  validateEncryptedFileStructure,
  validateExportPayloadSchemaV2,
  ExportSchemaError,
  getExportV2AadBase64,
} from '@main/import-export/schemaValidator';
import {
  EncryptedJsonImporter,
  inspectEncryptedExport,
  LEGACY_V1_WRONG_VAULT_MESSAGE,
  WRONG_PASSPHRASE_MESSAGE,
} from '@main/import-export/parsers/encryptedJsonParser';
import { encryptString } from '@main/crypto/encryption';

const hoisted = vi.hoisted(() => ({
  activeKey: null as Buffer | null,
}));

vi.mock('@main/database/connection', () => ({
  getDatabase: () => null,
  isDatabaseOpen: () => false,
  getActiveVaultId: () => 'vault-a',
  atomicWriteFile: vi.fn(),
  saveDatabase: vi.fn(),
}));

vi.mock('@main/ipc/authHandlers', () => ({
  getMasterKey: () => hoisted.activeKey,
}));

const { serializeEncryptedExport, serializeEncryptedExportV2, validateExportPassphrase } =
  await import('@main/ipc/exportHandlers');

function makeSampleV2Payload(): ExportPayloadV2 {
  const now = Date.now();
  return {
    formatVersion: 2,
    metadata: {
      appName: 'SecurePass Manager',
      appVersion: '0.1.0',
      exportedAt: now,
      formatVersion: 2,
      schemaVersion: 6,
      itemCount: 1,
      folderCount: 1,
      tagCount: 1,
      attachmentCount: 1,
      sourceVaultId: 'vault-a',
      sourceVaultName: 'Vault A',
    },
    folders: [
      {
        id: 'folder-1',
        parentId: null,
        name: 'Work',
        emoji: '💼',
        coverImage: null,
        createdAt: now,
        updatedAt: now,
        sortOrder: 0,
      },
    ],
    items: [
      {
        id: 'item-1',
        folderId: 'folder-1',
        title: 'GitHub',
        username: 'alice@example.com',
        password: 'super-secret-password-123!',
        url: 'https://github.com',
        notes: 'Personal access token notes',
        emoji: null,
        coverImage: null,
        createdAt: now,
        updatedAt: now,
        passwordUpdatedAt: now - 1000,
        isFavorite: true,
        sortOrder: 0,
        tagIds: ['tag-1'],
        otp: {
          secret: 'JBSWY3DPEHPK3PXP',
          period: 30,
          digits: 6,
          algorithm: 'SHA1',
        },
        passwordHistory: [{ password: 'old-password-000', changedAt: now - 5000 }],
        customFields: [
          {
            label: 'Recovery Email',
            fieldType: 'text',
            value: 'backup@example.com',
            sortOrder: 0,
          },
        ],
      },
    ],
    tags: [{ id: 'tag-1', name: 'Dev', color: '#6366f1' }],
    attachments: [
      {
        id: 'att-1',
        itemId: 'item-1',
        folderId: null,
        fileName: 'keys.txt',
        mimeType: 'text/plain',
        fileSize: 11,
        dataBase64: Buffer.from('hello world', 'utf-8').toString('base64'),
        createdAt: now,
      },
    ],
  };
}

function makeSampleV1Payload(key: Buffer): ExportPayload {
  const now = Date.now();
  return {
    formatVersion: 1,
    metadata: {
      appName: 'SecurePass Manager',
      appVersion: '0.1.0',
      exportedAt: now,
      formatVersion: 1,
      schemaVersion: 1,
      itemCount: 1,
      folderCount: 1,
      tagCount: 0,
      attachmentCount: 0,
    },
    folders: [
      {
        id: 'f1',
        parentId: null,
        name: 'Personal',
        emoji: null,
        coverImage: null,
        createdAt: now,
        updatedAt: now,
        sortOrder: 0,
      },
    ],
    items: [
      {
        id: 'i1',
        folderId: 'f1',
        title: 'Legacy Entry',
        username: 'bob',
        passwordEncrypted: encryptString('legacy-pass', key).toString('base64'),
        url: 'https://legacy.example',
        notesEncrypted: null,
        emoji: null,
        coverImage: null,
        createdAt: now,
        updatedAt: now,
        isFavorite: true,
        sortOrder: 0,
        tagIds: [],
        otpSecretEncrypted: encryptString('JBSWY3DPEHPK3PXP', key).toString('base64'),
        otpPeriod: 30,
        otpDigits: 6,
        otpAlgorithm: 'SHA1',
      },
    ],
    tags: [],
    attachments: [],
  };
}

describe('Export .spm v2 & Schema Validator', () => {
  beforeEach(() => {
    hoisted.activeKey = randomBytes(32);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    hoisted.activeKey = null;
  });

  it('supports format versions [1, 2]', () => {
    expect(getSupportedFormatVersions()).toEqual([1, 2]);
  });

  it('validates export passphrase length strictly', () => {
    expect(validateExportPassphrase('')).toMatch(/required/i);
    expect(validateExportPassphrase('short')).toMatch(
      new RegExp(`at least ${EXPORT_V2.MIN_PASSPHRASE_LENGTH}`, 'i'),
    );
    expect(validateExportPassphrase('a'.repeat(1025))).toMatch(/at most/i);
    expect(validateExportPassphrase('correct-horse-battery-staple')).toBeNull();
  });

  it('round-trips a .spm v2 export with Argon2id/PBKDF2 fallback and AAD', async () => {
    const payload = makeSampleV2Payload();
    const passphrase = 'correct-horse-battery-staple';
    const encryptedFile = await serializeEncryptedExportV2(payload, passphrase);

    expect(encryptedFile.magic).toBe(EXPORT_MAGIC);
    expect(encryptedFile.formatVersion).toBe(2);
    expect(['argon2id', 'pbkdf2']).toContain(encryptedFile.kdfAlgorithm);
    expect(Buffer.from(encryptedFile.salt, 'base64')).toHaveLength(EXPORT_V2.SALT_BYTES);
    expect(encryptedFile.aad).toBe(getExportV2AadBase64());

    const content = JSON.stringify(encryptedFile);
    expect(inspectEncryptedExport(content)).toEqual({
      formatVersion: 2,
      requiresPassphrase: true,
      kdfAlgorithm: encryptedFile.kdfAlgorithm,
    });

    // Different vault DEK (or null) must not affect v2 decryption.
    hoisted.activeKey = null;
    const importer = new EncryptedJsonImporter();
    const parsed = await importer.parseAsync(content, { passphrase });

    expect(parsed.folders).toHaveLength(1);
    expect(parsed.tags).toHaveLength(1);
    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0].password).toBe('super-secret-password-123!');
    expect(parsed.items[0].notes).toBe('Personal access token notes');
    expect(parsed.items[0].isFavorite).toBe(true);
    expect(parsed.items[0].otp).toEqual({
      secret: 'JBSWY3DPEHPK3PXP',
      period: 30,
      digits: 6,
      algorithm: 'SHA1',
    });
    expect(parsed.items[0].passwordHistory).toHaveLength(1);
    expect(parsed.items[0].customFields).toHaveLength(1);
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0].rawData.toString('utf-8')).toBe('hello world');
  });

  it('rejects a wrong passphrase and tampered AAD or ciphertext', async () => {
    const encryptedFile = await serializeEncryptedExportV2(
      makeSampleV2Payload(),
      'valid-passphrase-123',
    );
    const importer = new EncryptedJsonImporter();

    await expect(
      importer.parseAsync(JSON.stringify(encryptedFile), { passphrase: 'wrong-passphrase-456' }),
    ).rejects.toThrow(WRONG_PASSPHRASE_MESSAGE);

    // Tampered AAD must be rejected by header validation.
    const badAad = { ...encryptedFile, aad: Buffer.from('SPM:v1:export').toString('base64') };
    expect(() => validateEncryptedFileStructure(badAad)).toThrow(ExportSchemaError);

    // Tampered ciphertext must fail AES-GCM authentication.
    const ct = Buffer.from(encryptedFile.ciphertext, 'base64');
    ct[0] ^= 0xff;
    const tampered = { ...encryptedFile, ciphertext: ct.toString('base64') };
    await expect(
      importer.parseAsync(JSON.stringify(tampered), { passphrase: 'valid-passphrase-123' }),
    ).rejects.toThrow(WRONG_PASSPHRASE_MESSAGE);

    // Synchronous parse() refuses v2 files cleanly.
    expect(() => importer.parse(JSON.stringify(encryptedFile))).toThrow(/passphrase/i);
  });

  it('rejects invalid KDF parameters and salt lengths in v2 headers', async () => {
    const encryptedFile = await serializeEncryptedExportV2(
      makeSampleV2Payload(),
      'valid-passphrase-123',
    );

    expect(() =>
      validateEncryptedFileStructure({
        ...encryptedFile,
        salt: randomBytes(16).toString('base64'),
      }),
    ).toThrow(ExportSchemaError);

    expect(() =>
      validateEncryptedFileStructure({
        ...encryptedFile,
        kdfAlgorithm: 'argon2id',
        kdfParams: { algorithm: 'argon2id', memoryCost: 999_999_999, timeCost: 3, parallelism: 4 },
      }),
    ).toThrow(ExportSchemaError);

    expect(() => validateExportPayloadSchemaV2({ formatVersion: 2 })).toThrow(ExportSchemaError);
  });

  it('keeps backward compatibility with .spm v1 and explains wrong-vault failure', () => {
    const vaultAKey = randomBytes(32);
    const vaultBKey = randomBytes(32);
    const v1File = serializeEncryptedExport(makeSampleV1Payload(vaultAKey), vaultAKey);
    const content = JSON.stringify(v1File);

    expect(inspectEncryptedExport(content)).toEqual({
      formatVersion: 1,
      requiresPassphrase: false,
    });

    const importer = new EncryptedJsonImporter();

    // Same vault DEK succeeds and maps OTP.
    hoisted.activeKey = vaultAKey;
    const parsed = importer.parse(content);
    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0].password).toBe('legacy-pass');
    expect(parsed.items[0].otp).toEqual({
      secret: 'JBSWY3DPEHPK3PXP',
      period: 30,
      digits: 6,
      algorithm: 'SHA1',
    });

    // Different vault DEK gives an actionable legacy v1 message.
    hoisted.activeKey = vaultBKey;
    expect(() => importer.parse(content)).toThrow(LEGACY_V1_WRONG_VAULT_MESSAGE);
  });

  it('calls secureClear on sensitive buffers during v2 serialize and parse', async () => {
    const clearSpy = vi.spyOn(secureMemory, 'secureClear');
    const passphrase = 'wipe-check-passphrase';

    const encryptedFile = await serializeEncryptedExportV2(makeSampleV2Payload(), passphrase);
    expect(clearSpy.mock.calls.length).toBeGreaterThanOrEqual(4);

    clearSpy.mockClear();
    const importer = new EncryptedJsonImporter();
    await importer.parseAsync(JSON.stringify(encryptedFile), { passphrase });
    expect(clearSpy.mock.calls.length).toBeGreaterThanOrEqual(5);
  });
});
