import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import { registerAuthHandlers, clearKeys } from '@main/ipc/authHandlers';
import { registerVaultHandlers } from '@main/ipc/vaultHandlers';
import { registerItemHandlers } from '@main/ipc/itemHandlers';
import { registerFolderHandlers } from '@main/ipc/folderHandlers';
import { registerFileHandlers } from '@main/ipc/fileHandlers';
import { registerTrashHandlers } from '@main/ipc/trashHandlers';
import { registerHealthHandlers } from '@main/ipc/healthHandlers';
import { registerOtpHandlers } from '@main/ipc/otpHandlers';
import { registerAuditHandlers } from '@main/ipc/auditHandlers';
import { closeDatabase, initializeSqlJs } from '@main/database/connection';
import { invalidateRegistryCache } from '@main/file-system/vaultRegistry';
import { ItemRepository } from '@main/database/repositories/ItemRepository';
import { TagRepository } from '@main/database/repositories/TagRepository';
import { TrashRepository } from '@main/database/repositories/TrashRepository';
import { FileAttachmentRepository } from '@main/database/repositories/FileAttachmentRepository';
import { clearSearchIndex } from '@main/services/searchIndexService';
import type {
  AuditLogQueryResult,
  DuplicateMergePreview,
  DuplicateMergeResult,
  ItemDecrypted,
  TotpConfig,
  TrashEntryView,
} from '@shared/types';

/**
 * Fase 4 / Task 4.1.1 (v0.15.0) — Duplicate merge lifecycle over the real
 * vault DB and real encrypted attachment files:
 * preview (zero-secret) -> merge 1 primary + 2 duplicates (TOTP, notes,
 * tags, attachments, alternate URL) -> TRASH_EMPTY must not destroy the
 * attachments re-parented to the primary -> a duplicate can still be
 * restored from Trash with its password/notes/TOTP/tags intact.
 */

const testDataDir = join(process.cwd(), 'test-data', 'duplicate-merge-lifecycle-flow');
const sourceDir = join(testDataDir, 'sources');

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
  },
  powerMonitor: {
    getSystemIdleTime: vi.fn(() => 0),
    on: vi.fn(),
  },
  shell: {
    showItemInFolder: vi.fn(),
  },
}));

interface IpcResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
}

const senderEvent = {
  sender: {
    isDestroyed: () => true,
    send: () => undefined,
  },
};

async function invokeIpc<T>(channel: string, ...args: unknown[]): Promise<T> {
  const handler = ipcHandlers.get(channel);
  if (!handler) throw new Error(`No IPC handler registered for channel: ${channel}`);
  return handler(senderEvent, ...args) as T;
}

const itemRepo = new ItemRepository();
const tagRepo = new TagRepository();
const trashRepo = new TrashRepository();
const attachmentRepo = new FileAttachmentRepository();

const MASTER_PASSWORD = 'Merge!Lifecycle2026#Master';
const PRIMARY_PASSWORD = 'PrimaryMerge!Pass2026';
const DUP_ONE_PASSWORD = 'DuplicateOne!Pass2026';
const DUP_TWO_PASSWORD = 'DuplicateTwo!Pass2026';
const OTP_SECRET = 'JBSWY3DPEHPK3PXP';
const SHARED_USERNAME = 'merge.user@example.com';
const PRIMARY_NOTES = 'Primary merged notes';
const DUP_ONE_NOTES = 'Duplicate one notes';
const DUP_TWO_NOTES = 'Duplicate two notes';

function resetTestData(): void {
  try {
    closeDatabase();
  } catch {
    // ignore
  }
  clearKeys();
  clearSearchIndex();
  invalidateRegistryCache();
  if (existsSync(testDataDir)) {
    rmSync(testDataDir, { recursive: true, force: true });
  }
  mkdirSync(join(testDataDir, 'vaults'), { recursive: true });
  mkdirSync(join(testDataDir, 'vault-auth'), { recursive: true });
  mkdirSync(sourceDir, { recursive: true });
}

interface SeededLogin {
  id: string;
  title: string;
}

async function createVaultAndFolder(): Promise<string> {
  const vaultResult = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.VAULT_CREATE, {
    name: 'Duplicate Merge Flow Vault',
    masterPassword: MASTER_PASSWORD,
  });
  expect(vaultResult.success, vaultResult.error).toBe(true);

  const folderResult = await invokeIpc<IpcResult<{ id: string }>>(IPC_CHANNELS.FOLDER_CREATE, {
    parentId: null,
    name: 'Accounts',
  });
  expect(folderResult.success, folderResult.error).toBe(true);
  return folderResult.data!.id;
}

async function createLogin(
  folderId: string,
  opts: {
    title: string;
    password: string;
    notes: string;
    url: string;
    urlMatchMode?: 'base_domain' | 'host' | 'host_port' | 'exact' | 'never';
    otpSecret?: string;
  },
): Promise<SeededLogin> {
  const created = await invokeIpc<IpcResult<ItemDecrypted>>(IPC_CHANNELS.ITEM_CREATE, {
    folderId,
    title: opts.title,
    username: SHARED_USERNAME,
    password: opts.password,
    notes: opts.notes,
    url: opts.url,
    ...(opts.urlMatchMode ? { urlMatchMode: opts.urlMatchMode } : {}),
    ...(opts.otpSecret
      ? {
          otpConfig: { secret: opts.otpSecret, period: 30, digits: 6, algorithm: 'SHA1' },
        }
      : {}),
  });
  expect(created.success, created.error).toBe(true);
  return { id: created.data!.id, title: created.data!.title };
}

async function createTag(name: string): Promise<string> {
  const tag = await invokeIpc<{ id: string }>(IPC_CHANNELS.TAG_CREATE, { name });
  expect(tag.id).toBeTruthy();
  return tag.id;
}

async function attachFile(
  itemId: string,
  fileName: string,
  content: string,
): Promise<{ id: string; storagePath: string }> {
  const sourcePath = join(sourceDir, fileName);
  writeFileSync(sourcePath, content, 'utf-8');
  const attached = await invokeIpc<IpcResult<{ id: string; storagePath: string }>>(
    IPC_CHANNELS.FILE_ATTACH,
    { itemId, filePath: sourcePath },
  );
  expect(attached.success, attached.error).toBe(true);
  expect(existsSync(attached.data!.storagePath)).toBe(true);
  return attached.data!;
}

async function previewAttachmentContent(attachmentId: string): Promise<string> {
  const preview = await invokeIpc<IpcResult<{ dataBase64: string }>>(IPC_CHANNELS.FILE_PREVIEW, {
    attachmentId,
  });
  expect(preview.success, preview.error).toBe(true);
  return Buffer.from(preview.data!.dataBase64, 'base64').toString('utf-8');
}

async function getDecryptedItem(itemId: string): Promise<ItemDecrypted> {
  const result = await invokeIpc<IpcResult<ItemDecrypted>>(IPC_CHANNELS.ITEM_GET_BY_ID, {
    id: itemId,
  });
  expect(result.success, result.error).toBe(true);
  return result.data!;
}

async function getOtpConfig(itemId: string): Promise<TotpConfig | null> {
  const result = await invokeIpc<IpcResult<TotpConfig | null>>(IPC_CHANNELS.OTP_GET_CONFIG, {
    itemId,
  });
  expect(result.success, result.error).toBe(true);
  return result.data ?? null;
}

/** Seeds the canonical 3-item duplicate group used by both lifecycle tests. */
async function seedThreeDuplicates(folderId: string) {
  const primary = await createLogin(folderId, {
    title: 'Merge Primary',
    password: PRIMARY_PASSWORD,
    notes: PRIMARY_NOTES,
    url: 'https://login.example.com/auth',
  });
  const dupOne = await createLogin(folderId, {
    title: 'Merge Duplicate One',
    password: DUP_ONE_PASSWORD,
    notes: DUP_ONE_NOTES,
    url: 'https://login.example.com/signin',
  });
  const dupTwo = await createLogin(folderId, {
    title: 'Merge Duplicate Two',
    password: DUP_TWO_PASSWORD,
    notes: DUP_TWO_NOTES,
    url: 'https://login.example.com/auth',
    urlMatchMode: 'host',
    otpSecret: OTP_SECRET,
  });

  const sharedTagId = await createTag('Work');
  const dupTagId = await createTag('Finance');
  await invokeIpc(IPC_CHANNELS.TAG_ATTACH, { itemId: primary.id, tagId: sharedTagId });
  await invokeIpc(IPC_CHANNELS.TAG_ATTACH, { itemId: dupOne.id, tagId: sharedTagId });
  await invokeIpc(IPC_CHANNELS.TAG_ATTACH, { itemId: dupTwo.id, tagId: dupTagId });

  const dupOneAttachment = await attachFile(
    dupOne.id,
    'dup-one-note.txt',
    'attachment-one-plaintext',
  );
  const dupTwoAttachment = await attachFile(
    dupTwo.id,
    'dup-two-note.txt',
    'attachment-two-plaintext',
  );

  return { primary, dupOne, dupTwo, sharedTagId, dupTagId, dupOneAttachment, dupTwoAttachment };
}

async function mergeThree(
  primaryId: string,
  duplicateIds: string[],
): Promise<DuplicateMergeResult> {
  const preview = await invokeIpc<IpcResult<DuplicateMergePreview>>(
    IPC_CHANNELS.HEALTH_PREVIEW_DUPLICATE_MERGE,
    { itemIds: [primaryId, ...duplicateIds] },
  );
  expect(preview.success, preview.error).toBe(true);
  expect(preview.data!.items).toHaveLength(3);
  expect(preview.data!.hasDifferingPasswords).toBe(true);
  // Zero plaintext secrets may leave the main process in the preview.
  const serialized = JSON.stringify(preview.data);
  expect(serialized).not.toContain(PRIMARY_PASSWORD);
  expect(serialized).not.toContain(DUP_ONE_PASSWORD);
  expect(serialized).not.toContain(DUP_TWO_PASSWORD);
  expect(serialized).not.toContain(PRIMARY_NOTES);
  expect(serialized).not.toContain(OTP_SECRET);

  const merged = await invokeIpc<IpcResult<DuplicateMergeResult>>(
    IPC_CHANNELS.HEALTH_MERGE_DUPLICATES,
    {
      primaryItemId: primaryId,
      duplicateItemIds: duplicateIds,
      options: {
        keepPasswordFromItemId: primaryId,
        keepOtpFromItemId: duplicateIds[1],
        notesStrategy: 'append_others',
        mergeTags: true,
        mergeCustomFields: true,
        mergeAdditionalUrls: true,
        moveAttachments: true,
        preserveFavorite: true,
      },
    },
  );
  expect(merged.success, merged.error).toBe(true);
  return merged.data!;
}

describe('Duplicate merge lifecycle flow (Fase 4 / Task 4.1.1)', () => {
  beforeAll(async () => {
    registerAuthHandlers();
    registerVaultHandlers();
    registerFolderHandlers();
    registerItemHandlers();
    registerFileHandlers();
    registerTrashHandlers();
    registerHealthHandlers();
    registerOtpHandlers();
    registerAuditHandlers();
    await initializeSqlJs();
  });

  afterAll(() => {
    try {
      closeDatabase();
    } catch {
      // ignore
    }
    clearKeys();
    clearSearchIndex();
    invalidateRegistryCache();
    rmSync(testDataDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    resetTestData();
  });

  it('merges 3 duplicates (TOTP + notes + tags + attachments) and emptying Trash keeps primary attachments previewable', async () => {
    const folderId = await createVaultAndFolder();
    const seeded = await seedThreeDuplicates(folderId);

    const result = await mergeThree(seeded.primary.id, [seeded.dupOne.id, seeded.dupTwo.id]);

    expect(result.primaryItemId).toBe(seeded.primary.id);
    expect(result.mergedCount).toBe(2);
    expect(result.trashedItemIds.sort()).toEqual([seeded.dupOne.id, seeded.dupTwo.id].sort());
    expect(result.movedAttachmentCount).toBe(2);
    expect(result.archivedPasswordCount).toBeGreaterThanOrEqual(2);

    // Duplicates are gone from items and soft-deleted into Trash.
    expect(itemRepo.getById(seeded.dupOne.id)).toBeNull();
    expect(itemRepo.getById(seeded.dupTwo.id)).toBeNull();
    expect(trashRepo.getAll()).toHaveLength(2);

    const trashView = await invokeIpc<IpcResult<TrashEntryView[]>>(IPC_CHANNELS.TRASH_GET);
    expect(trashView.success, trashView.error).toBe(true);
    expect(trashView.data!.map((entry) => entry.title).sort()).toEqual(
      ['Merge Duplicate One', 'Merge Duplicate Two'].sort(),
    );
    expect(JSON.stringify(trashView.data)).not.toContain(DUP_ONE_PASSWORD);
    expect(JSON.stringify(trashView.data)).not.toContain('dataEncrypted');

    // Primary kept its own password, merged notes, unioned tags and the
    // duplicate's TOTP (re-encrypted under the DEK).
    const mergedItem = await getDecryptedItem(seeded.primary.id);
    expect(mergedItem.password).toBe(PRIMARY_PASSWORD);
    expect(mergedItem.notes).toContain(PRIMARY_NOTES);
    expect(mergedItem.notes).toContain(DUP_ONE_NOTES);
    expect(mergedItem.notes).toContain(DUP_TWO_NOTES);
    expect((mergedItem.tags ?? []).map((tag) => tag.id).sort()).toEqual(
      [seeded.sharedTagId, seeded.dupTagId].sort(),
    );
    expect((await getOtpConfig(seeded.primary.id))?.secret).toBe(OTP_SECRET);

    // The differing duplicate URL became an Alternate URL custom field.
    const alternateUrl = (mergedItem.customFields ?? []).find(
      (field) => field.label === 'Alternate URL',
    );
    expect(alternateUrl?.fieldType).toBe('url');
    expect(alternateUrl?.value).toBe('https://login.example.com/signin');

    // Attachments were re-parented to the primary before soft-delete.
    const primaryAttachments = attachmentRepo.getByItem(seeded.primary.id);
    expect(primaryAttachments.map((att) => att.fileName).sort()).toEqual([
      'dup-one-note.txt',
      'dup-two-note.txt',
    ]);
    expect(attachmentRepo.getByItem(seeded.dupOne.id)).toHaveLength(0);
    expect(attachmentRepo.getByItem(seeded.dupTwo.id)).toHaveLength(0);

    // Metadata-only audit event for the merge (mergedCount, no secrets).
    const audit = await invokeIpc<IpcResult<AuditLogQueryResult>>(IPC_CHANNELS.AUDIT_GET_EVENTS, {
      eventType: 'items_merged',
    });
    expect(audit.success, audit.error).toBe(true);
    const mergeEvents = (audit.data?.events ?? []).filter(
      (event) => event.eventType === 'items_merged',
    );
    expect(mergeEvents).toHaveLength(1);
    expect(mergeEvents[0].metadata).toMatchObject({
      itemId: seeded.primary.id,
      mergedCount: 2,
    });
    expect(JSON.stringify(mergeEvents)).not.toContain(PRIMARY_PASSWORD);
    expect(JSON.stringify(mergeEvents)).not.toContain(OTP_SECRET);

    // --- Empty Trash: the re-parented primary blobs must survive. ---
    const emptied = await invokeIpc<IpcResult>(IPC_CHANNELS.TRASH_EMPTY);
    expect(emptied.success, emptied.error).toBe(true);
    expect(trashRepo.getAll()).toHaveLength(0);

    expect(existsSync(seeded.dupOneAttachment.storagePath)).toBe(true);
    expect(existsSync(seeded.dupTwoAttachment.storagePath)).toBe(true);
    expect(attachmentRepo.getByItem(seeded.primary.id)).toHaveLength(2);
    expect(await previewAttachmentContent(seeded.dupOneAttachment.id)).toBe(
      'attachment-one-plaintext',
    );
    expect(await previewAttachmentContent(seeded.dupTwoAttachment.id)).toBe(
      'attachment-two-plaintext',
    );
  });

  it('restores a merged duplicate from Trash with password, notes, TOTP, tags and urlMatchMode intact', async () => {
    const folderId = await createVaultAndFolder();
    const seeded = await seedThreeDuplicates(folderId);

    await mergeThree(seeded.primary.id, [seeded.dupOne.id, seeded.dupTwo.id]);
    expect(trashRepo.getAll()).toHaveLength(2);

    // Restore the duplicate that carried TOTP + the Finance tag.
    const restored = await invokeIpc<IpcResult>(IPC_CHANNELS.TRASH_RESTORE, {
      originalId: seeded.dupTwo.id,
      originalType: 'item',
    });
    expect(restored.success, restored.error).toBe(true);

    const restoredItem = itemRepo.getById(seeded.dupTwo.id);
    expect(restoredItem).not.toBeNull();
    expect(restoredItem!.folderId).toBe(folderId);

    const decrypted = await getDecryptedItem(seeded.dupTwo.id);
    expect(restoredItem!.urlMatchMode).toBe('host');
    expect(decrypted.urlMatchMode).toBe('host');
    expect(decrypted.title).toBe('Merge Duplicate Two');
    expect(decrypted.password).toBe(DUP_TWO_PASSWORD);
    expect(decrypted.notes).toBe(DUP_TWO_NOTES);
    expect((decrypted.tags ?? []).map((tag) => tag.id)).toEqual([seeded.dupTagId]);
    expect((await getOtpConfig(seeded.dupTwo.id))?.secret).toBe(OTP_SECRET);

    // Attachments stayed with the primary (re-parented at merge time), so
    // the restored duplicate starts without attachments and Trash keeps
    // only the other duplicate.
    expect(tagRepo.getByItem(seeded.dupTwo.id).map((tag) => tag.id)).toEqual([seeded.dupTagId]);
    expect(attachmentRepo.getByItem(seeded.dupTwo.id)).toHaveLength(0);
    expect(attachmentRepo.getByItem(seeded.primary.id)).toHaveLength(2);
    expect(trashRepo.getAll().map((entry) => entry.originalId)).toEqual([seeded.dupOne.id]);
  });
});
