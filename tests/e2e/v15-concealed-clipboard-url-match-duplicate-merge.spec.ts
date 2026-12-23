/**
 * v15-concealed-clipboard-url-match-duplicate-merge.spec.ts
 *
 * E2E Playwright suite for SecurePass Manager v0.15.0 (Fase 4 / Task 4.1.2):
 *  1. Concealed Clipboard toggle — Settings -> Security ->
 *     "Exclude Copied Secrets from OS Clipboard History" defaults ON, can be
 *     turned off, and the choice persists across an app restart (same
 *     userData dir).
 *  2. URL Match Mode — changing the dropdown in ItemDetailView persists to
 *     the encrypted DB and is still shown when the item is reopened.
 *  3. Duplicate Login Merge — Password Health shows the duplicate group,
 *     the side-by-side Merge modal merges the items, the group disappears
 *     from Password Health, and the losing item appears in Trash.
 *
 * Every launch uses the isolated launcher in helpers.ts (fresh userData
 * unless a test explicitly reuses `ctx.userDataDir` to prove persistence),
 * so no real vault data is ever touched.
 */

import { test, expect } from '@playwright/test';
import type { Page } from 'playwright';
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

const MASTER_PASSWORD = 'E2Ev15!Vault#Pass2026';
const CONCEAL_CLIPBOARD_LABEL = 'Exclude Copied Secrets from OS Clipboard History';
const URL_MATCH_MODE_LABEL = 'URL Match Mode';
const URL_MATCH_FOLDER = 'URL Match Folder';
const URL_MATCH_ITEM_TITLE = 'URL Match Login';
const MERGE_USERNAME = 'merge.e2e@example.com';

/** Minimal shape of the preload bridge used by this spec. */
interface PageElectron {
  app: {
    getLifecyclePrefs: () => Promise<{
      success: boolean;
      data: { concealClipboard?: boolean } | null;
    }>;
  };
  folders: {
    create: (
      parentId: string | null,
      name: string,
    ) => Promise<{ success: boolean; data?: { id: string }; error?: string }>;
    getTree: () => Promise<{
      success: boolean;
      data?: Array<{ id: string; name: string; children?: unknown[] }>;
    }>;
  };
  items: {
    create: (
      folderId: string,
      fields: {
        title: string;
        username?: string;
        password?: string;
        url?: string;
        urlMatchMode?: string;
      },
    ) => Promise<{ success: boolean; data?: { id: string; title: string }; error?: string }>;
    getAll: () => Promise<{
      success: boolean;
      data?: Array<{ id: string; title: string }>;
    }>;
    getById: (id: string) => Promise<{
      success: boolean;
      data?: { id: string; title: string; urlMatchMode?: string } | null;
    }>;
  };
  trash: {
    get: () => Promise<{
      success: boolean;
      data?: Array<{ id: string; title: string; subtitle?: string | null }>;
    }>;
  };
}

async function dismissDebugPanelIfOpen(page: Page): Promise<void> {
  const closeButton = page.getByRole('button', { name: 'Close debug panel' });
  try {
    await closeButton.waitFor({ state: 'visible', timeout: 750 });
    await closeButton.click();
    await closeButton.waitFor({ state: 'hidden', timeout: 3000 });
  } catch {
    // Panel was not open.
  }
}

/**
 * The concealing toggle row in Settings -> Security. The `<label>` wraps the
 * checkbox and the label text, so resolve the checkbox through it instead of
 * relying on a generic position in the section.
 */
function concealClipboardCheckbox(page: Page) {
  return page
    .locator('label')
    .filter({ hasText: CONCEAL_CLIPBOARD_LABEL })
    .locator('input[type="checkbox"]')
    .first();
}

/** Open Settings -> Security (from the sidebar "Settings" entry). */
async function openSettingsSecurity(page: Page): Promise<void> {
  await page.locator('button:has-text("Settings")').first().click();
  // Settings opens on the General section; switch to Security via the
  // settings sidebar nav, then the Security heading replaces General.
  await page.locator('nav button:has-text("Security")').first().click();
  await expect(page.getByRole('heading', { name: 'Security' }).first()).toBeVisible({
    timeout: 10000,
  });
  await expect(concealClipboardCheckbox(page)).toBeVisible({ timeout: 10000 });
}

/**
 * Reload a folder's items in the renderer after seeding via IPC: navigate
 * Home first (the folder stays selected after UI creation, and re-clicking
 * it would toggle it off instead of reloading its item list).
 */
async function refreshFolderItems(page: Page, folderName: string): Promise<void> {
  const homeButton = page.locator('nav[aria-label="Breadcrumb"] button[aria-label="Go to home"]');
  try {
    await homeButton.first().waitFor({ state: 'visible', timeout: 2000 });
    await homeButton.first().click();
  } catch {
    // Some views navigate straight to Home when a folder is clicked.
  }
  await openFolder(page, folderName);
}

/** Open an item's detail view from the folder item list and return its URL Match Mode select. */
async function openItemUrlMatchModeSelect(page: Page, title: string) {
  const itemRow = page.locator('button[draggable="true"]').filter({ hasText: title }).first();
  await expect(itemRow).toBeVisible({ timeout: 10000 });
  await itemRow.click();
  const select = page.locator(`select[aria-label="${URL_MATCH_MODE_LABEL}"]`);
  await expect(select).toBeVisible({ timeout: 10000 });
  return select;
}

test.describe('v0.15.0 E2E: Concealed Clipboard, URL Match Mode & Duplicate Merge', () => {
  let ctx: E2EContext | null = null;

  test.afterEach(async () => {
    if (ctx) {
      try {
        await closeApp(ctx);
      } catch {
        // App may already be closed after a failure.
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

  // =========================================================================
  // Scenario 1: concealed-clipboard toggle defaults ON and persists off
  // across an app restart (same userData dir).
  // =========================================================================
  test('Concealed Clipboard toggle defaults on and persists across restart', async () => {
    const { page } = await launchAndUnlock();
    const userDataDir = ctx!.userDataDir;

    await openSettingsSecurity(page);

    const toggle = concealClipboardCheckbox(page);
    // Default ON — matches DEFAULT_LIFECYCLE_PREFERENCES.concealClipboard.
    await expect(toggle).toBeChecked({ timeout: 5000 });

    // Turn it off; the main process persists and echoes the new prefs back.
    await toggle.uncheck();
    await expect(toggle).not.toBeChecked({ timeout: 5000 });

    // Belt-and-braces: the persisted lifecycle prefs really say `false`
    // before we pay for a restart.
    await expect
      .poll(
        async () =>
          page.evaluate(async () => {
            const electron = (window as unknown as { electron: PageElectron }).electron;
            const prefs = (await electron.app.getLifecyclePrefs()).data;
            return prefs?.concealClipboard ?? null;
          }),
        { timeout: 10000 },
      )
      .toBe(false);

    // Restart the app against the SAME userData directory: Settings must
    // show the persisted OFF state instead of the ON default.
    await closeApp(ctx!);
    ctx = null;
    const restarted = await launchAndUnlock(userDataDir);

    await openSettingsSecurity(restarted.page);
    await expect(concealClipboardCheckbox(restarted.page)).not.toBeChecked({ timeout: 10000 });
    await dismissDebugPanelIfOpen(restarted.page);
  });

  // =========================================================================
  // Scenario 2: URL Match Mode dropdown in ItemDetailView persists to the
  // DB and is still shown when the item is reopened from the vault.
  // =========================================================================
  test('URL Match Mode change in ItemDetailView persists when the item is reopened', async () => {
    const { page } = await launchAndUnlock();

    await createFolder(page, URL_MATCH_FOLDER);

    // Seed an item with a URL through the preload bridge.
    const seededItemId = await page.evaluate(async (title) => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      const tree = await electron.folders.getTree();
      if (!tree.success || !tree.data) {
        throw new Error(`Failed to load folder tree: ${tree.error ?? 'unknown'}`);
      }
      const findFolder = (
        nodes: Array<{ id: string; name: string; children?: unknown[] }>,
      ): { id: string; name: string } | null => {
        for (const node of nodes) {
          if (node.name === 'URL Match Folder') return { id: node.id, name: node.name };
          const found = findFolder((node.children ?? []) as typeof nodes);
          if (found) return found;
        }
        return null;
      };
      const folder = findFolder(tree.data);
      if (!folder) {
        throw new Error('URL Match Folder not found in tree');
      }
      const item = await electron.items.create(folder.id, {
        title,
        username: 'urlmatch@example.co.id',
        password: 'UrlMatch!Secret2026',
        url: 'https://admin.example.co.id/login',
      });
      if (!item.success || !item.data) {
        throw new Error(`Failed to create item: ${item.error ?? 'unknown'}`);
      }
      return item.data.id;
    }, URL_MATCH_ITEM_TITLE);
    expect(seededItemId).toBeTruthy();

    await refreshFolderItems(page, URL_MATCH_FOLDER);
    const select = await openItemUrlMatchModeSelect(page, URL_MATCH_ITEM_TITLE);
    // Default mode for a freshly created item.
    await expect(select).toHaveValue('base_domain');

    await select.selectOption('host');

    // The change must reach the encrypted DB (polled via the IPC bridge).
    await expect
      .poll(
        async () =>
          page.evaluate(async (itemId) => {
            const electron = (window as unknown as { electron: PageElectron }).electron;
            const result = await electron.items.getById(itemId);
            return result.data?.urlMatchMode ?? null;
          }, seededItemId),
        { timeout: 10000 },
      )
      .toBe('host');

    // Navigate away and back: reopening the item from the DB must still
    // show the persisted mode in the dropdown.
    await refreshFolderItems(page, URL_MATCH_FOLDER);
    const reopenedSelect = await openItemUrlMatchModeSelect(page, URL_MATCH_ITEM_TITLE);
    await expect(reopenedSelect).toHaveValue('host');
    await dismissDebugPanelIfOpen(page);
  });

  // =========================================================================
  // Scenario 3: merge duplicate logins from Password Health — modal flow,
  // group disappears, loser lands in Trash.
  // =========================================================================
  test('merges duplicate logins from Password Health until the group is gone and the loser is in Trash', async () => {
    const { page } = await launchAndUnlock();

    // Seed two logins sharing the same host + username (duplicate group)
    // but with different passwords (differing-password banner in modal).
    await page.evaluate(async (username) => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      const folder = await electron.folders.create(null, 'Merge E2E Folder');
      if (!folder.success || !folder.data) {
        throw new Error(`Failed to create folder: ${folder.error ?? 'unknown'}`);
      }
      const alpha = await electron.items.create(folder.data.id, {
        title: 'Merge Alpha',
        username,
        password: 'MergeAlpha!Pass2026',
        url: 'https://login.example.com/auth',
      });
      if (!alpha.success) {
        throw new Error(`Failed to create Merge Alpha: ${alpha.error ?? 'unknown'}`);
      }
      const beta = await electron.items.create(folder.data.id, {
        title: 'Merge Beta',
        username,
        password: 'MergeBeta!Pass2026',
        url: 'https://login.example.com/signin',
      });
      if (!beta.success) {
        throw new Error(`Failed to create Merge Beta: ${beta.error ?? 'unknown'}`);
      }
    }, MERGE_USERNAME);

    // Open Password Health from the sidebar and find the duplicate group.
    await page.locator('aside button:has-text("Password Health")').first().click();
    await expect(page.getByText(/Duplicate Logins \(1 group\(s\)\)/).first()).toBeVisible({
      timeout: 10000,
    });
    await expect(page.getByText('Merge Alpha').first()).toBeVisible();
    await expect(page.getByText('Merge Beta').first()).toBeVisible();

    // Open the side-by-side merge modal for the group.
    await page.getByRole('button', { name: 'Merge', exact: true }).first().click();
    const modal = page.getByRole('dialog', { name: 'Merge Duplicate Logins' });
    await expect(modal).toBeVisible({ timeout: 10000 });
    // Exact text: the card titles, not the hidden <option> labels of the
    // "Keep password from" select (which append the username in parens).
    await expect(modal.getByText('Merge Alpha', { exact: true }).first()).toBeVisible();
    await expect(modal.getByText('Merge Beta', { exact: true }).first()).toBeVisible();
    await expect(modal.getByText('These items use different passwords')).toBeVisible();
    await expect(modal.getByText('Keep as Primary').first()).toBeVisible();

    // Merge with the recommended primary and default options.
    await modal.getByRole('button', { name: 'Merge Items', exact: true }).click();
    await expect(modal).toBeHidden({ timeout: 15000 });
    await expect(
      page
        .getByRole('status')
        .filter({ hasText: 'Merged 1 duplicate item(s). They were moved to Trash.' })
        .first(),
    ).toBeVisible({ timeout: 10000 });

    // The duplicate group disappears from Password Health.
    await expect(page.getByText(/Duplicate Logins \(/).first()).toHaveCount(0, {
      timeout: 10000,
    });

    // Exactly one item survives, and the loser shows up in Trash (IPC view).
    const remaining = await page.evaluate(async () => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      const items = await electron.items.getAll();
      const titles = (items.data ?? [])
        .map((item) => item.title)
        .filter((title) => title === 'Merge Alpha' || title === 'Merge Beta');
      const trash = await electron.trash.get();
      return {
        itemTitles: titles,
        trashTitles: (trash.data ?? []).map((entry) => entry.title),
      };
    });
    expect(remaining.itemTitles).toHaveLength(1);
    expect(remaining.trashTitles).toHaveLength(1);
    const trashedTitle = remaining.trashTitles[0];
    expect(['Merge Alpha', 'Merge Beta']).toContain(trashedTitle);
    expect(remaining.itemTitles).not.toContain(trashedTitle);

    // And the trashed loser is visible in the Trash view itself.
    await page.locator('aside button:has-text("Trash")').first().click();
    await expect(page.getByText(trashedTitle, { exact: true }).first()).toBeVisible({
      timeout: 10000,
    });
    await dismissDebugPanelIfOpen(page);
  });
});
