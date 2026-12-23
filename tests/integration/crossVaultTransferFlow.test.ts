import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import { isPathWithinDirectory } from '@shared/fileSecurity';
import type {
  Attachment,
  AuditLogQueryResult,
  CrossVaultInspectTargetResult,
  CrossVaultTransferResult,
  ItemDecrypted,
  PasswordHistoryEntryDecrypted,
  TotpConfig,
  TrashEntryView,
  VaultRegistryEntry,
} from '@shared/types';
import { registerAuthHandlers, clearKeys, getActiveAuthVaultId } from '@main/ipc/authHandlers';
import { registerVaultHandlers } from '@main/ipc/vaultHandlers';
import { registerFolderHandlers } from '@main/ipc/folderHandlers';
import { registerItemHandlers } from '@main/ipc/itemHandlers';
import { registerFileHandlers } from '@main/ipc/fileHandlers';
import { registerOtpHandlers } from '@main/ipc/otpHandlers';
import { registerTrashHandlers } from '@main/ipc/trashHandlers';
import { registerAuditHandlers } from '@main/ipc/auditHandlers';
import { closeDatabase, initializeSqlJs, isDatabaseOpen } from '@main/database/connection';
import { invalidateRegistryCache } from '@main/file-system/vaultRegistry';
import { resolveVaultAttachmentsDir } from '@main/file-system/vaultPathResolver';
import { clearSearchIndex } from '@main/services/searchIndexService';

/**
 * Fase 4 / Task 4.2 (v0.16.0) — Cross-vault item copy/move over two real
 * encrypted vaults: inspect target (metadata-only) -> copy 2 rich items
 * (TOTP, custom fields, tags, attachment, password history) -> verify
 * re-encrypted data in target -> move 1 item into a chosen target folder
 * with attachments but without password history -> source item goes to Trash.
 */

const testDataDir = join(process.cwd(), 'test-data', 'cross-vault-transfer-flow');
const sourceDir = join(testDataDir, 'sources');

const ipcHandlers = new Map<string, (_event: unknown, ...args: unknown[]) => unknown>();

vi.mock('electron', () => {
  class MockNotification {
    static isSupported = () => false;
    show = vi.fn();
    close = vi.fn();
    constructor(_options?: unknown) {}
  }
  class MockTray {
    isDestroyed() {
      return true;
    }
    setContextMenu() {}
    setImage() {}
    setToolTip() {}
    on() {}
    destroy() {}
  }
  return {
    app: {
      getPath: (name: string) => {
        if (name === 'userData') return testDataDir;
        if (name === 'appPath') return process.cwd();
        if (name === 'temp') return join(testDataDir, 'temp');
        throw new Error(`Unexpected Electron path request: ${name}`);
      },
      getAppPath: () => process.cwd(),
      getVersion: () => '0.16.0',
      getName: () => 'SecurePass Manager',
      isPackaged: false,
      on: vi.fn(),
      once: vi.fn(),
      whenReady: vi.fn(async () => undefined),
      quit: vi.fn(),
      requestSingleInstanceLock: vi.fn(() => true),
      releaseSingleInstanceLock: vi.fn(),
      setLoginItemSettings: vi.fn(),
      getLoginItemSettings: vi.fn(() => ({ openAtLogin: false })),
      setAppUserModelId: vi.fn(),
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
      showMessageBox: vi.fn(),
      showErrorBox: vi.fn(),
    },
    BrowserWindow: {
      getFocusedWindow: vi.fn(() => null),
      getAllWindows: vi.fn(() => []),
      fromWebContents: vi.fn(() => null),
    },
    powerMonitor: {
      getSystemIdleTime: vi.fn(() => 0),
      on: vi.fn(),
    },
    shell: {
      showItemInFolder: vi.fn(),
      openExternal: vi.fn(async () => undefined),
      openPath: vi.fn(async () => ''),
      trashItem: vi.fn(async () => undefined),
    },
    clipboard: {
      write: vi.fn(),
      writeText: vi.fn(),
      readText: vi.fn(() => ''),
      writeBuffer: vi.fn(),
      clear: vi.fn(),
    },
    Notification: MockNotification,
    Tray: MockTray,
    Menu: {
      buildFromTemplate: vi.fn(() => ({})),
      setApplicationMenu: vi.fn(),
    },
    screen: {
      getPrimaryDisplay: () => ({
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        workAreaSize: { width: 1920, height: 1040 },
        scaleFactor: 1,
      }),
      getAllDisplays: () => [],
      getCursorScreenPoint: () => ({ x: 0, y: 0 }),
      on: vi.fn(),
    },
    nativeImage: {
      createFromDataURL: vi.fn(() => ({ resize: () => ({}), isEmpty: () => false })),
      createEmpty: vi.fn(() => ({})),
      createFromPath: vi.fn(() => ({})),
    },
    globalShortcut: {
      register: vi.fn(() => true),
      unregister: vi.fn(),
      unregisterAll: vi.fn(),
      isRegistered: vi.fn(() => false),
    },
  };
});

interface IpcResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  code?: string;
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

const MASTER_PASSWORD = 'CrossVault!2026#Master';
const OTP_SECRET = 'JBSWY3DPEHPK3PXP';

const ITEM1_OLD_PASSWORD = 'ItemOne!OldPass2026';
const ITEM1_NEW_PASSWORD = 'ItemOne!NewPass2026';
const ITEM1_NOTES = 'Item one rich notes for cross-vault copy';
const ITEM1_URL = 'https://item1.example.com/login';
const ITEM1_ATTACHMENT_NAME = 'transfer-note.txt';
const ITEM1_ATTACHMENT_CONTENT = 'cross-vault-secret-attachment-content';

const ITEM2_PASSWORD = 'ItemTwo!Pass2026';
const ITEM2_NOTES = 'Item two notes';
const ITEM2_URL = 'https://item2.example.com/login';

const ITEM3_OLD_PASSWORD = 'ItemThree!OldPass2026';
const ITEM3_NEW_PASSWORD = 'ItemThree!NewPass2026';
const ITEM3_NOTES = 'Moved item notes';
const ITEM3_URL = 'https://item3.example.com/login';
const ITEM3_ATTACHMENT_NAME = 'move-note.txt';
const ITEM3_ATTACHMENT_CONTENT = 'moved-attachment-content';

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

async function createVault(name: string): Promise<VaultRegistryEntry> {
  const result = await invokeIpc<IpcResult<VaultRegistryEntry>>(IPC_CHANNELS.VAULT_CREATE, {
    name,
    masterPassword: MASTER_PASSWORD,
  });
  expect(result.success, result.error).toBe(true);
  return result.data!;
}

async function selectVault(vaultId: string): Promise<void> {
  const result = await invokeIpc<IpcResult>(IPC_CHANNELS.VAULT_SELECT, {
    vaultId,
    masterPassword: MASTER_PASSWORD,
  });
  expect(result.success, result.error).toBe(true);
  expect(getActiveAuthVaultId()).toBe(vaultId);
  expect(isDatabaseOpen()).toBe(true);
}

async function createFolder(name: string): Promise<{ id: string; name: string }> {
  const result = await invokeIpc<IpcResult<{ id: string; name: string }>>(
    IPC_CHANNELS.FOLDER_CREATE,
    { parentId: null, name },
  );
  expect(result.success, result.error).toBe(true);
  return result.data!;
}

async function createItem(
  folderId: string,
  fields: Record<string, unknown>,
): Promise<ItemDecrypted> {
  const created = await invokeIpc<IpcResult<ItemDecrypted>>(IPC_CHANNELS.ITEM_CREATE, {
    folderId,
    ...fields,
  });
  expect(created.success, created.error).toBe(true);
  return created.data!;
}

async function updateItem(itemId: string, fields: Record<string, unknown>): Promise<ItemDecrypted> {
  const updated = await invokeIpc<IpcResult<ItemDecrypted>>(IPC_CHANNELS.ITEM_UPDATE, {
    id: itemId,
    ...fields,
  });
  expect(updated.success, updated.error).toBe(true);
  return updated.data!;
}

async function getItem(itemId: string): Promise<ItemDecrypted> {
  const result = await invokeIpc<IpcResult<ItemDecrypted>>(IPC_CHANNELS.ITEM_GET_BY_ID, {
    id: itemId,
  });
  expect(result.success, result.error).toBe(true);
  return result.data!;
}

async function getAllItems(): Promise<ItemDecrypted[]> {
  const result = await invokeIpc<IpcResult<ItemDecrypted[]>>(IPC_CHANNELS.ITEM_GET_ALL);
  expect(result.success, result.error).toBe(true);
  return result.data!;
}

async function getPasswordHistory(itemId: string): Promise<PasswordHistoryEntryDecrypted[]> {
  const result = await invokeIpc<IpcResult<PasswordHistoryEntryDecrypted[]>>(
    IPC_CHANNELS.ITEM_GET_PASSWORD_HISTORY,
    { itemId },
  );
  expect(result.success, result.error).toBe(true);
  return result.data ?? [];
}

async function getOtpConfig(itemId: string): Promise<TotpConfig | null> {
  const result = await invokeIpc<IpcResult<TotpConfig | null>>(IPC_CHANNELS.OTP_GET_CONFIG, {
    itemId,
  });
  expect(result.success, result.error).toBe(true);
  return result.data ?? null;
}

async function createTag(name: string): Promise<string> {
  const tag = await invokeIpc<{ id: string; name: string }>(IPC_CHANNELS.TAG_CREATE, { name });
  expect(tag.id).toBeTruthy();
  return tag.id;
}

async function attachTag(itemId: string, tagId: string): Promise<void> {
  await invokeIpc(IPC_CHANNELS.TAG_ATTACH, { itemId, tagId });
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

async function getAttachments(itemId: string): Promise<Attachment[]> {
  const result = await invokeIpc<IpcResult<Attachment[]>>(IPC_CHANNELS.FILE_GET_BY_ITEM, {
    itemId,
  });
  expect(result.success, result.error).toBe(true);
  return result.data!;
}

async function previewAttachment(attachmentId: string): Promise<string> {
  const preview = await invokeIpc<IpcResult<{ dataBase64: string }>>(IPC_CHANNELS.FILE_PREVIEW, {
    attachmentId,
  });
  expect(preview.success, preview.error).toBe(true);
  return Buffer.from(preview.data!.dataBase64, 'base64').toString('utf-8');
}

async function getFolderTree(): Promise<
  Array<{ id: string; name: string; children?: Array<{ id: string; name: string }> }>
> {
  const result = await invokeIpc<IpcResult<Array<{ id: string; name: string }>>>(
    IPC_CHANNELS.FOLDER_GET_TREE,
  );
  expect(result.success, result.error).toBe(true);
  return result.data as Array<{
    id: string;
    name: string;
    children?: Array<{ id: string; name: string }>;
  }>;
}

async function getAuditEvents(
  eventType: string,
): Promise<Array<{ eventType: string; metadata: Record<string, unknown> | null }>> {
  const result = await invokeIpc<IpcResult<AuditLogQueryResult>>(IPC_CHANNELS.AUDIT_GET_EVENTS, {
    eventType,
  });
  expect(result.success, result.error).toBe(true);
  return (result.data?.events ?? []).filter((event) => event.eventType === eventType);
}

async function inspectTarget(targetVaultId: string): Promise<CrossVaultInspectTargetResult> {
  const result = await invokeIpc<IpcResult<CrossVaultInspectTargetResult>>(
    IPC_CHANNELS.VAULT_INSPECT_TRANSFER_TARGET,
    { targetVaultId, masterPassword: MASTER_PASSWORD },
  );
  expect(result.success, result.error).toBe(true);
  return result.data!;
}

async function transferItems(req: {
  itemIds: string[];
  targetVaultId: string;
  targetFolderId: string | null;
  mode: 'copy' | 'move';
  includeAttachments: boolean;
  includePasswordHistory: boolean;
}): Promise<CrossVaultTransferResult> {
  const result = await invokeIpc<IpcResult<CrossVaultTransferResult>>(
    IPC_CHANNELS.VAULT_TRANSFER_ITEMS,
    { ...req, masterPassword: MASTER_PASSWORD },
  );
  expect(result.success, result.error).toBe(true);
  return result.data!;
}

describe('Cross-vault transfer flow (Fase 4 / Task 4.2)', () => {
  beforeAll(async () => {
    registerAuthHandlers();
    registerVaultHandlers();
    registerFolderHandlers();
    registerItemHandlers();
    registerFileHandlers();
    registerOtpHandlers();
    registerTrashHandlers();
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

  it('copies rich items into a default target folder and moves an item into a chosen folder (attachments, history, audit, trash)', async () => {
    // -----------------------------------------------------------------------
    // Vault A: seed two rich source items.
    // -----------------------------------------------------------------------
    const vaultA = await createVault('Vault Alpha');
    expect(getActiveAuthVaultId()).toBe(vaultA.id);
    const folderA = await createFolder('Source Folder');

    const financeTagId = await createTag('Finance');
    const workTagId = await createTag('Work');

    const item1 = await createItem(folderA.id, {
      title: 'Copy Rich Login',
      username: 'rich@example.com',
      password: ITEM1_OLD_PASSWORD,
      url: ITEM1_URL,
      notes: ITEM1_NOTES,
      otpConfig: { secret: OTP_SECRET, period: 30, digits: 6, algorithm: 'SHA1' },
      customFields: [
        { label: 'Recovery Hint', fieldType: 'text', value: 'blue-river', sortOrder: 0 },
        { label: 'PIN', fieldType: 'hidden', value: '4821', sortOrder: 1 },
      ],
    });
    await updateItem(item1.id, { password: ITEM1_NEW_PASSWORD });
    await attachTag(item1.id, financeTagId);
    const sourceAttachment1 = await attachFile(
      item1.id,
      ITEM1_ATTACHMENT_NAME,
      ITEM1_ATTACHMENT_CONTENT,
    );

    const item2 = await createItem(folderA.id, {
      title: 'Copy Simple Login',
      username: 'simple@example.com',
      password: ITEM2_PASSWORD,
      url: ITEM2_URL,
      notes: ITEM2_NOTES,
      customFields: [{ label: 'Region', fieldType: 'text', value: 'Jakarta', sortOrder: 0 }],
    });
    await attachTag(item2.id, workTagId);

    // Sanity: source vault A has the archived password and attachment.
    expect((await getPasswordHistory(item1.id)).map((entry) => entry.password)).toContain(
      ITEM1_OLD_PASSWORD,
    );
    expect((await getItem(item1.id)).password).toBe(ITEM1_NEW_PASSWORD);

    // -----------------------------------------------------------------------
    // Vault B: create with an "Inbox" folder, then return to vault A.
    // -----------------------------------------------------------------------
    const vaultB = await createVault('Vault Bravo');
    expect(getActiveAuthVaultId()).toBe(vaultB.id);
    const inboxFolder = await createFolder('Inbox');
    expect(getActiveAuthVaultId()).toBe(vaultB.id);

    await selectVault(vaultA.id);
    expect(getActiveAuthVaultId()).toBe(vaultA.id);

    // -----------------------------------------------------------------------
    // Inspect target: metadata-only folder list, no secrets from either side.
    // -----------------------------------------------------------------------
    const inspect = await inspectTarget(vaultB.id);
    expect(inspect.targetVaultId).toBe(vaultB.id);
    expect(inspect.targetVaultName).toBe('Vault Bravo');
    expect(inspect.folders.map((folder) => folder.name)).toEqual(['Inbox']);
    expect(inspect.folders[0].id).toBe(inboxFolder.id);
    expect(inspect.folders[0].parentId).toBeNull();
    const serializedInspect = JSON.stringify(inspect);
    expect(serializedInspect).not.toContain(ITEM1_NEW_PASSWORD);
    expect(serializedInspect).not.toContain(ITEM1_OLD_PASSWORD);
    expect(serializedInspect).not.toContain(OTP_SECRET);

    // -----------------------------------------------------------------------
    // Copy: two items into default "Transferred Items" folder.
    // -----------------------------------------------------------------------
    const copyResult = await transferItems({
      itemIds: [item1.id, item2.id],
      targetVaultId: vaultB.id,
      targetFolderId: null,
      mode: 'copy',
      includeAttachments: true,
      includePasswordHistory: true,
    });
    expect(copyResult).toMatchObject({
      targetVaultId: vaultB.id,
      mode: 'copy',
      transferredCount: 2,
      copiedAttachmentCount: 1,
      trashedSourceIds: [],
    });
    expect(copyResult.targetFolderId).toBeTruthy();

    // Source items remain intact and the outgoing transfer is audited.
    expect((await getItem(item1.id)).password).toBe(ITEM1_NEW_PASSWORD);
    expect((await getItem(item2.id)).password).toBe(ITEM2_PASSWORD);
    const outEventsAfterCopy = await getAuditEvents('items_transferred_out');
    expect(outEventsAfterCopy).toHaveLength(1);
    expect(outEventsAfterCopy[0].metadata).toMatchObject({
      transferredCount: 2,
      transferMode: 'copy',
      targetVaultId: vaultB.id,
      sourceVaultId: vaultA.id,
    });
    expect(JSON.stringify(outEventsAfterCopy)).not.toContain(ITEM1_NEW_PASSWORD);
    expect(JSON.stringify(outEventsAfterCopy)).not.toContain(OTP_SECRET);

    // -----------------------------------------------------------------------
    // Verify copied data in vault B (fresh IDs, fresh-IV ciphertext).
    // -----------------------------------------------------------------------
    await selectVault(vaultB.id);
    expect(getActiveAuthVaultId()).toBe(vaultB.id);

    const itemsInB = await getAllItems();
    expect(itemsInB).toHaveLength(2);
    const copiedItem1 = itemsInB.find((item) => item.title === 'Copy Rich Login');
    const copiedItem2 = itemsInB.find((item) => item.title === 'Copy Simple Login');
    expect(copiedItem1).toBeTruthy();
    expect(copiedItem2).toBeTruthy();
    expect(copiedItem1!.id).not.toBe(item1.id);
    expect(copiedItem2!.id).not.toBe(item2.id);
    expect(copiedItem1!.id).not.toBe(copiedItem2!.id);
    expect(copiedItem1!.folderId).toBe(copyResult.targetFolderId);
    expect(copiedItem2!.folderId).toBe(copyResult.targetFolderId);

    const decrypted1 = await getItem(copiedItem1!.id);
    expect(decrypted1.username).toBe('rich@example.com');
    expect(decrypted1.password).toBe(ITEM1_NEW_PASSWORD);
    expect(decrypted1.notes).toBe(ITEM1_NOTES);
    expect(decrypted1.url).toBe(ITEM1_URL);
    expect(decrypted1.lastUsedAt).toBeNull();
    expect(decrypted1.useCount).toBe(0);

    const fields1 = new Map(
      (decrypted1.customFields ?? []).map((field) => [
        field.label,
        { fieldType: field.fieldType, value: field.value },
      ]),
    );
    expect(fields1.get('Recovery Hint')).toEqual({ fieldType: 'text', value: 'blue-river' });
    expect(fields1.get('PIN')).toEqual({ fieldType: 'hidden', value: '4821' });
    expect((decrypted1.tags ?? []).map((tag) => tag.name)).toEqual(['Finance']);
    expect((await getOtpConfig(copiedItem1!.id))?.secret).toBe(OTP_SECRET);

    const copiedHistory = await getPasswordHistory(copiedItem1!.id);
    expect(copiedHistory.map((entry) => entry.password)).toEqual([ITEM1_OLD_PASSWORD]);

    const copiedAttachments = await getAttachments(copiedItem1!.id);
    expect(copiedAttachments).toHaveLength(1);
    expect(copiedAttachments[0].fileName).toBe(ITEM1_ATTACHMENT_NAME);
    expect(copiedAttachments[0].id).not.toBe(sourceAttachment1.id);
    const attachmentsDirB = resolveVaultAttachmentsDir(vaultB.id);
    expect(isPathWithinDirectory(attachmentsDirB, copiedAttachments[0].storagePath)).toBe(true);
    expect(existsSync(copiedAttachments[0].storagePath)).toBe(true);
    expect(await previewAttachment(copiedAttachments[0].id)).toBe(ITEM1_ATTACHMENT_CONTENT);
    // Source attachment in vault A is untouched by a copy.
    expect(existsSync(sourceAttachment1.storagePath)).toBe(true);

    const decrypted2 = await getItem(copiedItem2!.id);
    expect(decrypted2.username).toBe('simple@example.com');
    expect(decrypted2.password).toBe(ITEM2_PASSWORD);
    expect(decrypted2.notes).toBe(ITEM2_NOTES);
    expect(decrypted2.url).toBe(ITEM2_URL);
    expect((decrypted2.tags ?? []).map((tag) => tag.name)).toEqual(['Work']);
    expect((decrypted2.customFields ?? []).map((field) => [field.label, field.value])).toEqual([
      ['Region', 'Jakarta'],
    ]);
    expect(await getAttachments(copiedItem2!.id)).toHaveLength(0);
    expect(await getPasswordHistory(copiedItem2!.id)).toHaveLength(0);

    const treeB = await getFolderTree();
    const defaultFolder = treeB.find((folder) => folder.id === copyResult.targetFolderId);
    expect(defaultFolder?.name).toBe('Transferred Items');

    const inEventsAfterCopy = await getAuditEvents('items_transferred_in');
    expect(inEventsAfterCopy).toHaveLength(1);
    expect(inEventsAfterCopy[0].metadata).toMatchObject({
      transferredCount: 2,
      transferMode: 'copy',
      sourceVaultId: vaultA.id,
      targetVaultId: vaultB.id,
    });
    const serializedInEvents = JSON.stringify(inEventsAfterCopy);
    expect(serializedInEvents).not.toContain(ITEM1_NEW_PASSWORD);
    expect(serializedInEvents).not.toContain(ITEM1_OLD_PASSWORD);
    expect(serializedInEvents).not.toContain(OTP_SECRET);

    // -----------------------------------------------------------------------
    // Vault A: seed item3 and MOVE it into vault B's "Inbox" folder without
    // password history (attachments included).
    // -----------------------------------------------------------------------
    await selectVault(vaultA.id);
    expect(getActiveAuthVaultId()).toBe(vaultA.id);

    const moveTagId = await createTag('MoveTag');
    const item3 = await createItem(folderA.id, {
      title: 'Moved Rich Login',
      username: 'moved@example.com',
      password: ITEM3_OLD_PASSWORD,
      url: ITEM3_URL,
      notes: ITEM3_NOTES,
      customFields: [
        { label: 'Environment', fieldType: 'text', value: 'production', sortOrder: 0 },
      ],
    });
    await updateItem(item3.id, { password: ITEM3_NEW_PASSWORD });
    await attachTag(item3.id, moveTagId);
    await attachFile(item3.id, ITEM3_ATTACHMENT_NAME, ITEM3_ATTACHMENT_CONTENT);
    expect((await getPasswordHistory(item3.id)).map((entry) => entry.password)).toContain(
      ITEM3_OLD_PASSWORD,
    );

    const inspectAgain = await inspectTarget(vaultB.id);
    const inbox = inspectAgain.folders.find((folder) => folder.name === 'Inbox');
    expect(inbox?.id).toBe(inboxFolder.id);

    const moveResult = await transferItems({
      itemIds: [item3.id],
      targetVaultId: vaultB.id,
      targetFolderId: inboxFolder.id,
      mode: 'move',
      includeAttachments: true,
      includePasswordHistory: false,
    });
    expect(moveResult).toEqual({
      targetVaultId: vaultB.id,
      mode: 'move',
      transferredCount: 1,
      copiedAttachmentCount: 1,
      trashedSourceIds: [item3.id],
      targetFolderId: inboxFolder.id,
    });

    // Source item is removed and appears in Trash with a decryptable title.
    const sourceGone = await invokeIpc<IpcResult>(IPC_CHANNELS.ITEM_GET_BY_ID, { id: item3.id });
    expect(sourceGone.success).toBe(false);

    const trash = await invokeIpc<IpcResult<TrashEntryView[]>>(IPC_CHANNELS.TRASH_GET);
    expect(trash.success, trash.error).toBe(true);
    const trashedEntry = trash.data!.find((entry) => entry.originalId === item3.id);
    expect(trashedEntry?.title).toBe('Moved Rich Login');
    expect(trashedEntry?.originalType).toBe('item');
    expect(JSON.stringify(trash.data)).not.toContain(ITEM3_NEW_PASSWORD);
    expect(JSON.stringify(trash.data)).not.toContain(ITEM3_OLD_PASSWORD);

    const outEventsAfterMove = await getAuditEvents('items_transferred_out');
    expect(outEventsAfterMove).toHaveLength(2);
    const moveOutEvent = outEventsAfterMove.find(
      (event) => event.metadata?.transferMode === 'move',
    );
    expect(moveOutEvent?.metadata).toMatchObject({
      transferredCount: 1,
      transferMode: 'move',
      targetVaultId: vaultB.id,
      sourceVaultId: vaultA.id,
    });
    expect(JSON.stringify(moveOutEvent)).not.toContain(ITEM3_NEW_PASSWORD);

    // -----------------------------------------------------------------------
    // Verify moved item in vault B: Inbox folder, no password history.
    // -----------------------------------------------------------------------
    await selectVault(vaultB.id);
    expect(getActiveAuthVaultId()).toBe(vaultB.id);

    const finalItemsB = await getAllItems();
    expect(finalItemsB).toHaveLength(3);
    expect(finalItemsB.some((item) => item.id === item3.id)).toBe(false);
    const movedItem = finalItemsB.find((item) => item.title === 'Moved Rich Login');
    expect(movedItem).toBeTruthy();
    expect(movedItem!.id).not.toBe(item3.id);
    expect(movedItem!.folderId).toBe(inboxFolder.id);

    const decryptedMoved = await getItem(movedItem!.id);
    expect(decryptedMoved.username).toBe('moved@example.com');
    expect(decryptedMoved.password).toBe(ITEM3_NEW_PASSWORD);
    expect(decryptedMoved.notes).toBe(ITEM3_NOTES);
    expect(decryptedMoved.url).toBe(ITEM3_URL);
    expect(decryptedMoved.lastUsedAt).toBeNull();
    expect(decryptedMoved.useCount).toBe(0);
    expect((decryptedMoved.customFields ?? []).map((field) => [field.label, field.value])).toEqual([
      ['Environment', 'production'],
    ]);
    expect((decryptedMoved.tags ?? []).map((tag) => tag.name)).toEqual(['MoveTag']);

    const movedAttachments = await getAttachments(movedItem!.id);
    expect(movedAttachments).toHaveLength(1);
    expect(movedAttachments[0].fileName).toBe(ITEM3_ATTACHMENT_NAME);
    expect(isPathWithinDirectory(attachmentsDirB, movedAttachments[0].storagePath)).toBe(true);
    expect(existsSync(movedAttachments[0].storagePath)).toBe(true);
    expect(await previewAttachment(movedAttachments[0].id)).toBe(ITEM3_ATTACHMENT_CONTENT);

    expect(await getPasswordHistory(movedItem!.id)).toHaveLength(0);

    const inEventsAfterMove = await getAuditEvents('items_transferred_in');
    expect(inEventsAfterMove).toHaveLength(2);
    const moveInEvent = inEventsAfterMove.find((event) => event.metadata?.transferMode === 'move');
    expect(moveInEvent?.metadata).toMatchObject({
      transferredCount: 1,
      transferMode: 'move',
      sourceVaultId: vaultA.id,
      targetVaultId: vaultB.id,
    });
    expect(JSON.stringify(moveInEvent)).not.toContain(ITEM3_NEW_PASSWORD);
    expect(JSON.stringify(moveInEvent)).not.toContain(ITEM3_OLD_PASSWORD);
  });
});
