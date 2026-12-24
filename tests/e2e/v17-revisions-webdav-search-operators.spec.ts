/**
 * v0.17.0 E2E: structured search operators, encrypted item revisions, and
 * zero-knowledge WebDAV sync against an isolated loopback mock server.
 *
 * Every launch uses a fresh isolated userData directory. The WebDAV scenario
 * replays an earlier valid push from the same vault to create a real conflict;
 * it never needs or exports the DEK or plaintext vault contents.
 */

import { test, expect } from '@playwright/test';
import type { Page } from 'playwright';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  launchApp,
  closeApp,
  waitForLockScreen,
  fillMasterPassword,
  waitForMainApp,
  openFolder,
  createFolder,
} from './helpers';
import type { E2EContext } from './helpers';

const MASTER_PASSWORD = 'E2Ev17!Vault#Pass2026';
const WEBDAV_USER = 'v17-e2e-user';
const WEBDAV_PASSWORD = 'V17WebDav!Pass2026';
const REMOTE_ROOT = '/SecurePass';

const SEARCH_FOLDER = 'V17 Search Folder';
const OTHER_FOLDER = 'V17 Other Folder';
const OTP_ITEM_TITLE = 'V17 OTP Login';
const FAVORITE_ITEM_TITLE = 'V17 Favorite Login';
const TAG_NAME = 'v17-tag';

const REVISION_FOLDER = 'V17 Revision Folder';
const REVISION_ITEM_TITLE = 'V17 Revision Login';
const SECRET_VALUE = 'V17-SECRET-RECOVERY-1234';
const OTP_SECRET = 'JBSWY3DPEHPK3PXP';
const HIDDEN_VALUE = 'V17-HIDDEN-FIELD-SECRET';
const CHANGED_HIDDEN_VALUE = 'V17-CHANGED-HIDDEN-FIELD';
const ORIGINAL_NOTES = `<p>Original public note <span data-secret="true" class="notion-secret-span">${SECRET_VALUE}</span></p>`;
const UPDATED_NOTES = '<p>Updated public note without the original secret block</p>';

const WEBDAV_FOLDER = 'V17 WebDAV Folder';
const WEBDAV_ITEM_TITLE = 'V17 WebDAV Login';

interface IpcResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
}

interface FolderNode {
  id: string;
  name: string;
  children?: FolderNode[];
}

interface CustomFieldInput {
  label: string;
  fieldType: 'text' | 'hidden' | 'url' | 'date';
  value: string;
  sortOrder?: number;
}

interface TotpInput {
  secret: string;
  period: number;
  digits: number;
  algorithm: string;
}

interface ItemInput {
  title: string;
  username?: string;
  password?: string;
  url?: string;
  notes?: string | null;
  otpConfig?: TotpInput | null;
  customFields?: CustomFieldInput[];
  isFavorite?: boolean;
}

interface ItemRow {
  id: string;
  title: string;
  folderId: string;
  username?: string;
  password?: string;
  notes?: string | null;
  isFavorite?: boolean;
  customFields?: Array<{
    label: string;
    fieldType: string;
    value: string;
    sortOrder: number;
  }>;
}

interface RevisionMeta {
  id: string;
  itemId: string;
  changedFields: string[];
  reason: 'edit' | 'restore' | 'merge' | 'duplicate';
  createdAt: number;
}

interface SearchResultRow {
  type: string;
  id: string;
  title: string;
}

interface WebDavConfigView {
  enabled: boolean;
  lastSyncedAt: number | null;
  lastSyncedDbSha256: string | null;
  lastError: string | null;
}

interface WebDavSyncResult {
  outcome: 'pushed' | 'pulled' | 'up_to_date' | 'conflict';
  syncedAt: number;
  mergePreview?: unknown;
}

/** Minimal runtime shape of the preload bridge used by this spec. */
interface PageElectron {
  folders: {
    create: (parentId: string | null, name: string) => Promise<IpcResult<FolderNode>>;
    getTree: () => Promise<IpcResult<FolderNode[]>>;
  };
  items: {
    create: (folderId: string, fields: ItemInput) => Promise<IpcResult<ItemRow>>;
    update: (id: string, fields: Partial<ItemInput>) => Promise<IpcResult<ItemRow | null>>;
    getById: (id: string) => Promise<IpcResult<ItemRow | null>>;
    getRevisions: (itemId: string) => Promise<IpcResult<RevisionMeta[]>>;
  };
  tags: {
    create: (name: string) => Promise<{ id: string; name: string }>;
    attach: (itemId: string, tagId: string) => Promise<void>;
  };
  search: {
    items: (query: string) => Promise<IpcResult<SearchResultRow[]>>;
  };
  vaults: {
    getActive: () => Promise<IpcResult<{ vaultId: string | null }>>;
  };
  webdav: {
    getConfig: () => Promise<IpcResult<WebDavConfigView | null>>;
    syncNow: () => Promise<IpcResult<WebDavSyncResult>>;
  };
}

interface ServerFile {
  bytes: Buffer;
  etag: string;
}

/** Small standalone WebDAV server; no Electron mocks or main-process imports. */
class LocalWebDavServer {
  files = new Map<string, ServerFile>();
  dirs = new Set<string>();
  private etagCounter = 0;
  private server: Server | null = null;
  baseUrl = '';

  private normalize(rawUrl: string): string {
    const pathname = decodeURIComponent(new URL(rawUrl, 'http://127.0.0.1').pathname);
    const trimmed = pathname.replace(/\/+$/, '');
    return trimmed.length === 0 ? '/' : trimmed;
  }

  private isDir(path: string): boolean {
    if (this.dirs.has(path)) return true;
    const prefix = path === '/' ? '/' : `${path}/`;
    for (const filePath of this.files.keys()) {
      if (filePath.startsWith(prefix)) return true;
    }
    for (const dirPath of this.dirs) {
      if (dirPath !== path && dirPath.startsWith(prefix)) return true;
    }
    return false;
  }

  private xmlEscape(value: string): string {
    return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  private propfindXml(path: string, depth: string): string {
    const responses: string[] = [];
    const selfFile = this.files.get(path);
    if (selfFile) {
      responses.push(
        `<d:response><d:href>${this.xmlEscape(path)}</d:href><d:propstat><d:prop>` +
          `<d:resourcetype/><d:getetag>${this.xmlEscape(selfFile.etag)}</d:getetag>` +
          `<d:getcontentlength>${selfFile.bytes.length}</d:getcontentlength>` +
          `</d:prop></d:propstat></d:response>`,
      );
    } else if (this.isDir(path)) {
      responses.push(
        `<d:response><d:href>${this.xmlEscape(path)}/</d:href><d:propstat><d:prop>` +
          `<d:resourcetype><d:collection/></d:resourcetype>` +
          `</d:prop></d:propstat></d:response>`,
      );
      if (depth === '1') {
        const prefix = path === '/' ? '/' : `${path}/`;
        for (const [filePath, file] of this.files) {
          if (!filePath.startsWith(prefix)) continue;
          if (filePath.slice(prefix.length).includes('/')) continue;
          responses.push(
            `<d:response><d:href>${this.xmlEscape(filePath)}</d:href><d:propstat><d:prop>` +
              `<d:resourcetype/><d:getetag>${this.xmlEscape(file.etag)}</d:getetag>` +
              `<d:getcontentlength>${file.bytes.length}</d:getcontentlength>` +
              `</d:prop></d:propstat></d:response>`,
          );
        }
        for (const dirPath of this.dirs) {
          if (dirPath === path || !dirPath.startsWith(prefix)) continue;
          if (dirPath.slice(prefix.length).includes('/')) continue;
          responses.push(
            `<d:response><d:href>${this.xmlEscape(dirPath)}/</d:href><d:propstat><d:prop>` +
              `<d:resourcetype><d:collection/></d:resourcetype>` +
              `</d:prop></d:propstat></d:response>`,
          );
        }
      }
    }
    return (
      '<?xml version="1.0" encoding="utf-8"?>' +
      '<d:multistatus xmlns:d="DAV:">' +
      responses.join('') +
      '</d:multistatus>'
    );
  }

  private handler = (
    req: import('node:http').IncomingMessage,
    res: import('node:http').ServerResponse,
  ) => {
    const method = req.method ?? 'GET';
    const path = this.normalize(req.url ?? '/');
    const expectedAuth = `Basic ${Buffer.from(`${WEBDAV_USER}:${WEBDAV_PASSWORD}`).toString('base64')}`;
    if (req.headers.authorization !== expectedAuth) {
      res.writeHead(401).end();
      return;
    }

    if (method === 'MKCOL') {
      req.resume();
      if (this.files.has(path) || this.dirs.has(path)) {
        res.writeHead(405).end();
        return;
      }
      this.dirs.add(path);
      res.writeHead(201).end();
      return;
    }

    if (method === 'OPTIONS') {
      req.resume();
      res.writeHead(200).end();
      return;
    }

    if (method === 'PROPFIND') {
      req.resume();
      const depth = req.headers.depth === '1' ? '1' : '0';
      if (!this.isDir(path) && !this.files.has(path)) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
      res.end(this.propfindXml(path, depth));
      return;
    }

    if (method === 'GET') {
      req.resume();
      const file = this.files.get(path);
      if (!file) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { ETag: file.etag, 'Content-Length': file.bytes.length });
      res.end(file.bytes);
      return;
    }

    if (method === 'PUT') {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        const existing = this.files.get(path);
        const ifMatch = req.headers['if-match'];
        if (typeof ifMatch === 'string' && (!existing || existing.etag !== ifMatch)) {
          res.writeHead(412).end();
          return;
        }
        this.etagCounter += 1;
        const etag = `"v${this.etagCounter}"`;
        this.files.set(path, { bytes: Buffer.concat(chunks), etag });
        res.writeHead(existing ? 204 : 201, { ETag: etag }).end();
      });
      return;
    }

    req.resume();
    res.writeHead(405).end();
  };

  async start(): Promise<void> {
    this.server = createServer(this.handler);
    await new Promise<void>((resolve) => {
      this.server!.listen(0, '127.0.0.1', () => resolve());
    });
    const address = this.server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${address.port}/dav`;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  snapshot(): Map<string, Buffer> {
    const result = new Map<string, Buffer>();
    for (const [path, file] of this.files) result.set(path, Buffer.from(file.bytes));
    return result;
  }

  /** Replay old bytes with fresh ETags so a later If-Match resolution is valid. */
  restore(snapshot: Map<string, Buffer>): void {
    this.files.clear();
    for (const [path, bytes] of snapshot) {
      this.etagCounter += 1;
      this.files.set(path, {
        bytes: Buffer.from(bytes),
        etag: `"replay-${this.etagCounter}"`,
      });
    }
  }
}

async function dismissDebugPanelIfOpen(page: Page): Promise<void> {
  const closeButton = page.getByRole('button', { name: 'Close debug panel' });
  try {
    await closeButton.waitFor({ state: 'visible', timeout: 750 });
    await closeButton.click();
    await closeButton.waitFor({ state: 'hidden', timeout: 3000 });
  } catch {
    // The debug panel is optional.
  }
}

async function createFolderAndGetId(page: Page, name: string): Promise<string> {
  // Use the UI helper so the Zustand folder tree is refreshed as well as SQLite.
  await createFolder(page, name);
  return await page.evaluate(async (folderName) => {
    const electron = (window as unknown as { electron: PageElectron }).electron;
    const result = await electron.folders.getTree();
    if (!result.success || !result.data) {
      throw new Error(`Failed to load folders: ${result.error ?? 'unknown'}`);
    }
    const findFolder = (nodes: FolderNode[]): FolderNode | null => {
      for (const node of nodes) {
        if (node.name === folderName) return node;
        const found = findFolder(node.children ?? []);
        if (found) return found;
      }
      return null;
    };
    const folder = findFolder(result.data);
    if (!folder) throw new Error(`Folder ${folderName} not found`);
    return folder.id;
  }, name);
}

async function createItemViaIpc(page: Page, folderId: string, fields: ItemInput): Promise<ItemRow> {
  return await page.evaluate(
    async ({ targetFolderId, itemFields }) => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      const result = await electron.items.create(targetFolderId, itemFields);
      if (!result.success || !result.data) {
        throw new Error(`Failed to create item: ${result.error ?? 'unknown'}`);
      }
      return result.data;
    },
    { targetFolderId: folderId, itemFields: fields },
  );
}

async function updateItemViaIpc(
  page: Page,
  itemId: string,
  fields: Partial<ItemInput>,
): Promise<void> {
  await page.evaluate(
    async ({ id, updateFields }) => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      const result = await electron.items.update(id, updateFields);
      if (!result.success) {
        throw new Error(`Failed to update item: ${result.error ?? 'unknown'}`);
      }
    },
    { id: itemId, updateFields: fields },
  );
}

async function getItemViaIpc(page: Page, itemId: string): Promise<ItemRow | null> {
  return await page.evaluate(async (id) => {
    const electron = (window as unknown as { electron: PageElectron }).electron;
    const result = await electron.items.getById(id);
    return result.success ? (result.data ?? null) : null;
  }, itemId);
}

async function getRevisionsViaIpc(page: Page, itemId: string): Promise<RevisionMeta[]> {
  return await page.evaluate(async (id) => {
    const electron = (window as unknown as { electron: PageElectron }).electron;
    const result = await electron.items.getRevisions(id);
    if (!result.success) throw new Error(`Failed to list revisions: ${result.error ?? 'unknown'}`);
    return result.data ?? [];
  }, itemId);
}

async function getActiveVaultId(page: Page): Promise<string> {
  return await page.evaluate(async () => {
    const electron = (window as unknown as { electron: PageElectron }).electron;
    const result = await electron.vaults.getActive();
    if (!result.success || !result.data?.vaultId) {
      throw new Error(`No active vault: ${result.error ?? 'unknown'}`);
    }
    return result.data.vaultId;
  });
}

async function syncWebDavNow(page: Page): Promise<WebDavSyncResult> {
  return await page.evaluate(async () => {
    const electron = (window as unknown as { electron: PageElectron }).electron;
    const result = await electron.webdav.syncNow();
    if (!result.success || !result.data) {
      throw new Error(`WebDAV sync failed: ${result.error ?? 'unknown'}`);
    }
    return result.data;
  });
}

async function refreshFolderItems(page: Page, folderName: string): Promise<void> {
  const homeButton = page.locator('nav[aria-label="Breadcrumb"] button[aria-label="Go to home"]');
  if (
    await homeButton
      .first()
      .isVisible()
      .catch(() => false)
  ) {
    await homeButton.first().click();
  } else {
    const treeItem = page.locator(`[role="treeitem"]:has-text("${folderName}")`).first();
    if ((await treeItem.getAttribute('aria-selected')) === 'true') {
      await treeItem.click();
      await page.waitForTimeout(450);
    }
  }
  await openFolder(page, folderName);
}

async function openItemFromFolder(page: Page, title: string): Promise<void> {
  const itemRow = page.locator('button[draggable="true"]').filter({ hasText: title }).first();
  await expect(itemRow).toBeVisible({ timeout: 10000 });
  await itemRow.click();
}

async function fillQuickFind(page: Page, query: string): Promise<void> {
  const input = page.locator('.notion-quick-find-input');
  await expect(input).toBeVisible();
  await input.fill(query);
  // Quick Find debounces IPC searches by 150 ms.
  await page.waitForTimeout(300);
}

function quickFindResult(page: Page, title: string) {
  return page.locator('[data-result-index]').filter({ hasText: title });
}

async function setCheckbox(page: Page, label: string, checked: boolean): Promise<void> {
  const checkbox = page
    .locator('label')
    .filter({ hasText: label })
    .locator('input[type="checkbox"]')
    .first();
  if (checked) await checkbox.check();
  else await checkbox.uncheck();
}

test.describe('v0.17.0 E2E: Search operators, Item revisions & WebDAV sync', () => {
  test.describe.configure({ timeout: 180_000 });

  let ctx: E2EContext | null = null;

  test.afterEach(async () => {
    if (ctx) {
      try {
        await closeApp(ctx);
      } catch {
        // The app may already be closed after a failure.
      }
      ctx = null;
    }
  });

  async function launchAndUnlock(userDataDir?: string): Promise<E2EContext> {
    const launched = await launchApp(userDataDir ? { userDataDir } : {});
    ctx = launched;
    await waitForLockScreen(launched.page);
    await fillMasterPassword(launched.page, MASTER_PASSWORD);
    await waitForMainApp(launched.page);
    return launched;
  }

  test('structured operators and filter pills work in global Quick Find', async () => {
    const { page } = await launchAndUnlock();
    const searchFolderId = await createFolderAndGetId(page, SEARCH_FOLDER);
    const otherFolderId = await createFolderAndGetId(page, OTHER_FOLDER);
    const otpItem = await createItemViaIpc(page, searchFolderId, {
      title: OTP_ITEM_TITLE,
      username: 'otp@example.com',
      password: 'OtpPass!2026',
      otpConfig: { secret: OTP_SECRET, period: 30, digits: 6, algorithm: 'SHA1' },
    });
    const favoriteItem = await createItemViaIpc(page, otherFolderId, {
      title: FAVORITE_ITEM_TITLE,
      username: 'favorite@example.com',
      password: 'FavoritePass!2026',
    });

    await page.evaluate(
      async ({ itemId, favoriteId, tagName }) => {
        const electron = (window as unknown as { electron: PageElectron }).electron;
        const tag = await electron.tags.create(tagName);
        await electron.tags.attach(itemId, tag.id);
        const favorited = await electron.items.update(favoriteId, { isFavorite: true });
        if (!favorited.success) throw new Error('Failed to favorite item');
      },
      { itemId: otpItem.id, favoriteId: favoriteItem.id, tagName: TAG_NAME },
    );

    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k');
    await expect(page.locator('.notion-quick-find-input')).toBeVisible();

    await fillQuickFind(page, `tag:${TAG_NAME}`);
    await expect(quickFindResult(page, OTP_ITEM_TITLE)).toBeVisible();
    await expect(quickFindResult(page, FAVORITE_ITEM_TITLE)).toHaveCount(0);

    await fillQuickFind(page, `in:"${SEARCH_FOLDER}"`);
    await expect(quickFindResult(page, OTP_ITEM_TITLE)).toBeVisible();
    await expect(quickFindResult(page, FAVORITE_ITEM_TITLE)).toHaveCount(0);

    await fillQuickFind(page, 'has:2fa');
    await expect(quickFindResult(page, OTP_ITEM_TITLE)).toBeVisible();
    await expect(quickFindResult(page, FAVORITE_ITEM_TITLE)).toHaveCount(0);
    const removeFilter = page.getByRole('button', { name: 'Remove filter' }).first();
    await expect(removeFilter).toBeVisible();
    await expect(removeFilter.locator('..')).toContainText('has: 2fa');

    await fillQuickFind(page, 'is:fav');
    await expect(quickFindResult(page, FAVORITE_ITEM_TITLE)).toBeVisible();
    await expect(quickFindResult(page, OTP_ITEM_TITLE)).toHaveCount(0);

    await fillQuickFind(page, '-has:2fa');
    await expect(quickFindResult(page, FAVORITE_ITEM_TITLE)).toBeVisible();
    await expect(quickFindResult(page, OTP_ITEM_TITLE)).toHaveCount(0);

    await fillQuickFind(page, 'has:2fa');
    await page.getByRole('button', { name: 'Remove filter' }).first().click();
    await expect(page.locator('.notion-quick-find-input')).toHaveValue('');
    await dismissDebugPanelIfOpen(page);
  });

  test('revision preview keeps /secret blurred and restore creates an undo revision', async () => {
    const { page } = await launchAndUnlock();
    const folderId = await createFolderAndGetId(page, REVISION_FOLDER);
    const item = await createItemViaIpc(page, folderId, {
      title: REVISION_ITEM_TITLE,
      username: 'revision@example.com',
      password: 'RevisionPass!2026',
      notes: ORIGINAL_NOTES,
      otpConfig: { secret: OTP_SECRET, period: 30, digits: 6, algorithm: 'SHA1' },
      customFields: [{ label: 'API Key', fieldType: 'hidden', value: HIDDEN_VALUE, sortOrder: 0 }],
    });

    await updateItemViaIpc(page, item.id, {
      notes: UPDATED_NOTES,
      customFields: [
        { label: 'API Key', fieldType: 'hidden', value: CHANGED_HIDDEN_VALUE, sortOrder: 0 },
      ],
    });
    const revisions = await getRevisionsViaIpc(page, item.id);
    expect(revisions).toHaveLength(1);
    expect(revisions[0].reason).toBe('edit');
    expect(revisions[0].changedFields).toEqual(expect.arrayContaining(['notes', 'customFields']));

    await refreshFolderItems(page, REVISION_FOLDER);
    await openItemFromFolder(page, REVISION_ITEM_TITLE);
    await page.locator('button:has-text("Item revisions")').first().click();
    const drawer = page
      .getByRole('heading', { name: 'Item Revisions', exact: true })
      .locator('..')
      .locator('..');
    await expect(drawer.getByText('Item Revisions', { exact: true })).toBeVisible();
    await drawer.locator('ul').first().locator('button').first().click();

    const secretSpan = drawer.locator('.notion-secret-span').first();
    await expect(secretSpan).toBeVisible({ timeout: 10000 });
    await expect(secretSpan).toContainText(SECRET_VALUE);
    await expect(secretSpan).not.toHaveClass(/is-revealed/);
    expect(await secretSpan.evaluate((element) => getComputedStyle(element).filter)).toContain(
      'blur',
    );
    await expect(drawer.getByText(HIDDEN_VALUE, { exact: false })).toHaveCount(0);
    await expect(drawer.getByText(OTP_SECRET, { exact: false })).toHaveCount(0);

    await drawer.getByRole('button', { name: 'Restore all fields', exact: true }).click();
    const confirm = page.getByRole('dialog', { name: 'Restore all fields from this revision?' });
    await expect(confirm).toBeVisible();
    await confirm.getByRole('button', { name: 'Restore all fields', exact: true }).click();
    await expect(confirm).toBeHidden();

    await expect
      .poll(
        async () => {
          const restored = await getItemViaIpc(page, item.id);
          const afterRestore = await getRevisionsViaIpc(page, item.id);
          return {
            notes: restored?.notes ?? null,
            hiddenValue: restored?.customFields?.[0]?.value ?? null,
            hasRestoreRevision: afterRestore.some((revision) => revision.reason === 'restore'),
          };
        },
        { timeout: 15000 },
      )
      .toEqual({
        notes: ORIGINAL_NOTES,
        hiddenValue: HIDDEN_VALUE,
        hasRestoreRevision: true,
      });

    const secretSearchTitles = await page.evaluate(async (secret) => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      const result = await electron.search.items(secret);
      return (result.data ?? [])
        .filter((entry) => entry.type === 'item')
        .map((entry) => entry.title);
    }, SECRET_VALUE);
    expect(secretSearchTitles).not.toContain(REVISION_ITEM_TITLE);
    await dismissDebugPanelIfOpen(page);
  });

  test('WebDAV test/push/conflict/smart-merge converges through the real UI', async () => {
    const server = new LocalWebDavServer();
    await server.start();
    try {
      const { page } = await launchAndUnlock();
      const folderId = await createFolderAndGetId(page, WEBDAV_FOLDER);
      const item = await createItemViaIpc(page, folderId, {
        title: WEBDAV_ITEM_TITLE,
        username: 'webdav@example.com',
        password: 'WebDavItem!2026',
        notes: '<p>remote baseline</p>',
      });
      const vaultId = await getActiveVaultId(page);
      const remotePrefix = `/dav${REMOTE_ROOT}/${vaultId}`;

      await page.locator('button:has-text("Settings")').first().click();
      await page.locator('nav button:has-text("Data")').first().click();
      const dataSection = page
        .locator('section')
        .filter({ hasText: 'WebDAV Sync (Zero-Knowledge)' })
        .first();
      await expect(dataSection).toBeVisible({ timeout: 10000 });
      const field = (label: string) =>
        dataSection.locator('label').filter({ hasText: label }).locator('input').first();
      await field('Server URL').fill(server.baseUrl);
      await field('Username').fill(WEBDAV_USER);
      await dataSection
        .locator('label')
        .filter({ hasText: 'Password' })
        .locator('input[type="password"]')
        .first()
        .fill(WEBDAV_PASSWORD);
      await field('Remote Path').fill(REMOTE_ROOT);
      await setCheckbox(page, 'Enable WebDAV sync for this vault', true);
      await setCheckbox(page, 'Auto-sync on unlock', false);
      await setCheckbox(page, 'Auto-sync after changes (5s debounce)', false);
      await setCheckbox(page, 'Allow insecure HTTP for localhost only', true);

      await dataSection.getByRole('button', { name: 'Test Connection', exact: true }).click();
      await expect(
        dataSection.getByRole('status').filter({ hasText: 'Connection successful.' }).first(),
      ).toBeVisible({ timeout: 15000 });
      await dataSection.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(
        dataSection.getByRole('status').filter({ hasText: 'WebDAV settings saved.' }).first(),
      ).toBeVisible({ timeout: 10000 });

      const syncButton = dataSection.getByRole('button', { name: 'Sync Now', exact: true });
      await expect(syncButton).toBeEnabled();
      await syncButton.click();
      await expect(
        dataSection.getByRole('status').filter({ hasText: 'WebDAV sync completed.' }).first(),
      ).toBeVisible({ timeout: 30000 });
      expect(server.files.has(`${remotePrefix}/vault.db`)).toBe(true);
      expect(server.files.has(`${remotePrefix}/vault.auth.json`)).toBe(true);
      expect(server.files.has(`${remotePrefix}/sync-manifest.json`)).toBe(true);
      const firstPushSnapshot = server.snapshot();

      // Advance the local vault twice. The second push becomes lastSynced;
      // the third edit remains local and is intentionally not uploaded.
      await updateItemViaIpc(page, item.id, { notes: '<p>local second</p>' });
      expect((await syncWebDavNow(page)).outcome).toBe('pushed');
      await updateItemViaIpc(page, item.id, { notes: '<p>local third</p>' });

      // Replay the first valid remote generation. It decrypts with the same
      // active DEK, while both sides differ from lastSynced => true conflict.
      server.restore(firstPushSnapshot);
      const conflict = await syncWebDavNow(page);
      expect(conflict.outcome).toBe('conflict');
      expect(conflict.mergePreview).toBeDefined();

      const modal = page.getByRole('dialog', { name: 'Smart Merge' });
      await expect(modal).toBeVisible({ timeout: 15000 });
      await expect(modal.locator('[data-testid^="merge-conflict-"]').first()).toBeVisible();
      const firstConflictChoices = modal.locator('[role="radiogroup"]').first();
      await firstConflictChoices.getByRole('radio', { name: 'Keep Both', exact: true }).click();
      await modal.getByRole('button', { name: 'Merge & Save', exact: true }).click();
      await expect(modal).toBeHidden({ timeout: 30000 });
      await expect(
        dataSection.locator('span[role="status"]').filter({ hasText: 'Synced' }).first(),
      ).toBeVisible({ timeout: 15000 });

      const convergence = await page.evaluate(async (prefix) => {
        const electron = (window as unknown as { electron: PageElectron }).electron;
        const config = await electron.webdav.getConfig();
        return {
          lastSyncedAt: config.data?.lastSyncedAt ?? null,
          lastSyncedDbSha256: config.data?.lastSyncedDbSha256 ?? null,
          remoteManifest: prefix,
        };
      }, `${remotePrefix}/sync-manifest.json`);
      expect(convergence.lastSyncedAt).not.toBeNull();
      expect(convergence.lastSyncedDbSha256).toMatch(/^[a-f0-9]{64}$/i);
      const manifestBytes = server.files.get(convergence.remoteManifest)?.bytes;
      expect(manifestBytes).toBeDefined();
      const manifest = JSON.parse(manifestBytes!.toString('utf-8')) as { dbSha256: string };
      expect(manifest.dbSha256).toBe(convergence.lastSyncedDbSha256);
      await dismissDebugPanelIfOpen(page);
    } finally {
      await server.stop();
    }
  });
});
