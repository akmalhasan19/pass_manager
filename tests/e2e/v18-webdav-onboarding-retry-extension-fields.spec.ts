/**
 * v0.18.0 E2E: WebDAV new-device onboarding via "Connect from WebDAV",
 * Settings background sync interval + `pending_retry` status, and recovery
 * after the WebDAV server becomes available again.
 *
 * Uses a standalone loopback WebDAV mock server and fresh isolated userData
 * directories per device.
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
  createFolder,
  openFolder,
} from './helpers';
import type { E2EContext } from './helpers';

const MASTER_PASSWORD = 'E2Ev18!Vault#Pass2026';
const WEBDAV_USER = 'v18-e2e-user';
const WEBDAV_PASSWORD = 'V18WebDav!Pass2026';
const REMOTE_ROOT = '/SecurePass';

const FOLDER_NAME = 'V18 WebDAV Folder';
const ITEM_TITLE = 'V18 WebDAV Login';

interface IpcResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
}

interface WebDavConfigView {
  enabled: boolean;
  serverUrl: string;
  remotePath: string;
  periodicSyncIntervalMinutes: number;
  pendingUpload: boolean;
  nextRetryAt: number | null;
  lastError: string | null;
  lastSyncedAt: number | null;
}

interface WebDavSyncResult {
  outcome: 'pushed' | 'pulled' | 'up_to_date' | 'conflict';
  syncedAt: number;
}

interface PageElectron {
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

/** Minimal standalone WebDAV server with a toggleable 503 outage mode. */
class LocalWebDavServer {
  files = new Map<string, ServerFile>();
  dirs = new Set<string>();
  mode: 'ok' | 'http503' = 'ok';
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

    if (this.mode === 'http503') {
      req.resume();
      res.writeHead(503).end();
      return;
    }

    const expectedAuth = `Basic ${Buffer.from(`${WEBDAV_USER}:${WEBDAV_PASSWORD}`).toString('base64')}`;
    if (req.headers.authorization !== expectedAuth) {
      req.resume();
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

async function getWebDavConfig(page: Page): Promise<WebDavConfigView | null> {
  return await page.evaluate(async () => {
    const electron = (window as unknown as { electron: PageElectron }).electron;
    const result = await electron.webdav.getConfig();
    if (!result.success) {
      throw new Error(`Failed to get WebDAV config: ${result.error ?? 'unknown'}`);
    }
    return result.data ?? null;
  });
}

async function launchAndSetupVault(): Promise<E2EContext> {
  const launched = await launchApp();
  await waitForLockScreen(launched.page);
  await fillMasterPassword(launched.page, MASTER_PASSWORD);
  await waitForMainApp(launched.page);
  return launched;
}

test.describe('v0.18.0 E2E: WebDAV onboarding, periodic sync & pending retry', () => {
  test.describe.configure({ timeout: 240_000 });

  test('Device A pushes and shows pending_retry while offline; Device B connects from WebDAV and unlocks with the same password', async () => {
    const server = new LocalWebDavServer();
    await server.start();
    let deviceA: E2EContext | null = null;
    let deviceB: E2EContext | null = null;

    try {
      // ------------------------------------------------------------------
      // Device A: create vault, configure WebDAV with periodic interval,
      // test/save/sync, then observe pending_retry during an outage.
      // ------------------------------------------------------------------
      deviceA = await launchAndSetupVault();
      const pageA = deviceA.page;
      await createFolder(pageA, FOLDER_NAME);
      const newItemButton = pageA.locator('button:has-text("New Item")').first();
      await newItemButton.click();
      const titleInput = pageA.locator('input[placeholder="Untitled"]').first();
      const editButton = pageA.locator('button:has-text("Edit")').first();
      await pageA
        .locator('input[placeholder="Untitled"], button:has-text("Edit")')
        .first()
        .waitFor({ state: 'visible', timeout: 5000 });
      if (!(await titleInput.isVisible())) {
        await editButton.click();
      }
      await titleInput.waitFor({ state: 'visible', timeout: 5000 });
      await titleInput.fill(ITEM_TITLE);
      await titleInput.blur();
      await pageA
        .locator(`button[draggable="true"]:has-text("${ITEM_TITLE}")`)
        .first()
        .waitFor({ state: 'visible', timeout: 5000 });

      const vaultId = await getActiveVaultId(pageA);
      const remotePrefix = `/dav${REMOTE_ROOT}/${vaultId}`;

      await pageA.locator('button:has-text("Settings")').first().click();
      await pageA.locator('nav button:has-text("Data")').first().click();
      const getDataSection = () =>
        pageA.locator('section').filter({ hasText: 'WebDAV Sync (Zero-Knowledge)' }).first();
      await expect(getDataSection()).toBeVisible({ timeout: 10000 });

      const field = (label: string) =>
        getDataSection().locator('label').filter({ hasText: label }).locator('input').first();
      await field('Server URL').fill(server.baseUrl);
      await field('Username').fill(WEBDAV_USER);
      await getDataSection()
        .locator('label')
        .filter({ hasText: 'Password' })
        .locator('input[type="password"]')
        .first()
        .fill(WEBDAV_PASSWORD);
      await field('Remote Path').fill(REMOTE_ROOT);
      await setCheckbox(pageA, 'Enable WebDAV sync for this vault', true);
      await setCheckbox(pageA, 'Auto-sync on unlock', false);
      await setCheckbox(pageA, 'Auto-sync after changes (5s debounce)', false);
      await setCheckbox(pageA, 'Allow insecure HTTP for localhost only', true);

      // Background sync interval select.
      const periodicSelect = getDataSection()
        .locator('label')
        .filter({ hasText: 'Background sync interval' })
        .locator('select')
        .first();
      await periodicSelect.selectOption('5');

      await getDataSection().getByRole('button', { name: 'Test Connection', exact: true }).click();
      await expect(
        getDataSection().getByRole('status').filter({ hasText: 'Connection successful.' }).first(),
      ).toBeVisible({ timeout: 15000 });
      await getDataSection().getByRole('button', { name: 'Save', exact: true }).click();
      await expect(
        getDataSection().getByRole('status').filter({ hasText: 'WebDAV settings saved.' }).first(),
      ).toBeVisible({ timeout: 10000 });

      expect(await getWebDavConfig(pageA)).toMatchObject({
        enabled: true,
        serverUrl: server.baseUrl,
        remotePath: REMOTE_ROOT,
        periodicSyncIntervalMinutes: 5,
      });

      const syncButton = getDataSection().getByRole('button', { name: 'Sync Now', exact: true });
      await syncButton.click();
      await expect(
        getDataSection().getByRole('status').filter({ hasText: 'WebDAV sync completed.' }).first(),
      ).toBeVisible({ timeout: 30000 });
      expect(server.files.has(`${remotePrefix}/vault.db`)).toBe(true);
      expect(server.files.has(`${remotePrefix}/vault.auth.json`)).toBe(true);
      expect(server.files.has(`${remotePrefix}/sync-manifest.json`)).toBe(true);

      // Server goes down: manual sync failure must surface pending_retry.
      server.mode = 'http503';
      await getDataSection().getByRole('button', { name: 'Sync Now', exact: true }).click();
      await expect
        .poll(async () => (await getWebDavConfig(pageA))?.pendingUpload ?? false, {
          timeout: 15000,
        })
        .toBe(true);

      // Reload the Settings section so the UI status comes from persisted config.
      await pageA.locator('nav button:has-text("General")').first().click();
      await pageA.locator('nav button:has-text("Data")').first().click();
      await expect(getDataSection()).toBeVisible({ timeout: 10000 });
      await expect(
        getDataSection().locator('span[role="status"]').filter({ hasText: 'Pending sync' }).first(),
      ).toBeVisible({ timeout: 15000 });
      await expect(
        getDataSection()
          .getByRole('status')
          .filter({ hasText: /changes will retry automatically/i })
          .first(),
      ).toBeVisible({ timeout: 10000 });

      // Sidebar quick-sync control switches to the amber pending badge.
      const sidebarPending = pageA.locator('aside button:has-text("Pending sync")').first();
      await expect(sidebarPending).toBeVisible({ timeout: 10000 });

      // Server recovers: Sync Now clears pendingUpload and returns to Synced.
      server.mode = 'ok';
      await getDataSection().getByRole('button', { name: 'Sync Now', exact: true }).click();
      await expect
        .poll(async () => (await getWebDavConfig(pageA))?.pendingUpload ?? true, {
          timeout: 30000,
        })
        .toBe(false);
      await expect(
        getDataSection().locator('span[role="status"]').filter({ hasText: 'Synced' }).first(),
      ).toBeVisible({ timeout: 15000 });
      await expect(
        getDataSection()
          .getByRole('status')
          .filter({ hasText: /changes will retry automatically/i }),
      ).toHaveCount(0);
      const recoveredConfig = await getWebDavConfig(pageA);
      expect(recoveredConfig?.pendingUpload).toBe(false);
      expect(recoveredConfig?.nextRetryAt).toBeNull();
      expect(recoveredConfig?.lastError).toBeNull();

      // Close Device A before bringing up a fresh Device B.
      await closeApp(deviceA);
      deviceA = null;

      // ------------------------------------------------------------------
      // Device B: brand-new userData, connect through the Lock Screen
      // "Connect from WebDAV" dialog, unlock with the same master password.
      // ------------------------------------------------------------------
      deviceB = await launchApp();
      const pageB = deviceB.page;
      await waitForLockScreen(pageB);

      await pageB.locator('button:has-text("Connect from WebDAV")').first().click();
      const dialog = pageB.getByRole('dialog', { name: 'Connect from WebDAV' });
      await expect(dialog).toBeVisible({ timeout: 10000 });

      await dialog.locator('#webdav-server-url').fill(server.baseUrl);
      await dialog.locator('#webdav-username').fill(WEBDAV_USER);
      await dialog.locator('#webdav-password').fill(WEBDAV_PASSWORD);
      await dialog.locator('#webdav-remote-path').fill(REMOTE_ROOT);
      await dialog
        .locator('label')
        .filter({ hasText: 'Allow insecure HTTP (localhost only)' })
        .locator('input[type="checkbox"]')
        .check();

      await dialog.getByRole('button', { name: 'Find Vaults', exact: true }).click();
      const vaultRadio = dialog.getByRole('radio').first();
      await expect(vaultRadio).toBeVisible({ timeout: 20000 });
      await vaultRadio.click();
      await dialog.locator('#webdav-local-vault-name').fill('Device B Vault');
      await dialog.getByRole('button', { name: 'Download & Connect', exact: true }).click();

      // On systems without safeStorage the dialog shows a Done step; otherwise
      // it closes automatically.
      const doneButton = dialog.getByRole('button', { name: 'Done', exact: true });
      await Promise.race([
        doneButton.waitFor({ state: 'visible', timeout: 30000 }).catch(() => undefined),
        dialog.waitFor({ state: 'hidden', timeout: 30000 }).catch(() => undefined),
      ]);
      if (await doneButton.isVisible().catch(() => false)) {
        await doneButton.click();
      }
      await expect(dialog).toBeHidden({ timeout: 10000 });

      // The lock screen switches to unlock mode for the connected vault.
      await expect(pageB.locator('#confirm-password')).toBeHidden({ timeout: 15000 });
      await fillMasterPassword(pageB, MASTER_PASSWORD);
      await waitForMainApp(pageB);

      const connectedConfig = await getWebDavConfig(pageB);
      expect(connectedConfig).toMatchObject({
        enabled: true,
        serverUrl: server.baseUrl,
        remotePath: REMOTE_ROOT,
      });

      await openFolder(pageB, FOLDER_NAME);
      await expect(
        pageB.locator('button[draggable="true"]').filter({ hasText: ITEM_TITLE }).first(),
      ).toBeVisible({ timeout: 15000 });
    } finally {
      if (deviceA) {
        try {
          await closeApp(deviceA);
        } catch {
          // App may already be closed.
        }
      }
      if (deviceB) {
        try {
          await closeApp(deviceB);
        } catch {
          // App may already be closed.
        }
      }
      await server.stop();
    }
  });
});
