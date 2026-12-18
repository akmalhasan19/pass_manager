import { test, expect } from '@playwright/test';
import {
  launchApp,
  closeApp,
  waitForLockScreen,
  fillMasterPassword,
  waitForMainApp,
  createFolder,
  openFolder,
  createItem,
  quickFind,
} from './helpers';
import type { E2EContext } from './helpers';
import type { Page } from 'playwright';

const MASTER_PASSWORD = 'E2Ev05!P@ssw0rd2024';

interface PageElectron {
  folders: {
    getTree: () => Promise<{
      success: boolean;
      data: Array<{ id: string; name: string; children?: unknown[] }>;
    }>;
  };
  items: {
    getAll: () => Promise<{
      success: boolean;
      data: Array<{ id: string; title: string; folderId: string }>;
    }>;
    update: (id: string, fields: Record<string, unknown>) => Promise<{ success: boolean }>;
  };
  tags: {
    create: (name: string, color?: string) => Promise<{ id: string; name: string; color: string }>;
    attach: (itemId: string, tagId: string) => Promise<void>;
  };
}

async function getFolderIdByName(page: Page, name: string): Promise<string> {
  return await page.evaluate(async (wantedName) => {
    const electron = (window as unknown as { electron: PageElectron }).electron;
    const result = await electron.folders.getTree();
    const folder = result.data.find((entry) => entry.name === wantedName);
    if (!folder) {
      throw new Error(`Folder not found: ${wantedName}`);
    }
    return folder.id;
  }, name);
}

async function getItemsByTitle(
  page: Page,
  titles: string[],
): Promise<Array<{ id: string; title: string; folderId: string }>> {
  return await page.evaluate(async (wantedTitles) => {
    const electron = (window as unknown as { electron: PageElectron }).electron;
    const result = await electron.items.getAll();
    return result.data
      .filter((entry) => wantedTitles.includes(entry.title))
      .map((entry) => ({ id: entry.id, title: entry.title, folderId: entry.folderId }));
  }, titles);
}

test.describe('v0.5.0 integration E2E: bulk ops, Home overview & QuickFind tag routing', () => {
  let ctx: E2EContext;

  test.beforeEach(async () => {
    ctx = await launchApp();
    await waitForLockScreen(ctx.page);
    await fillMasterPassword(ctx.page, MASTER_PASSWORD);
    await waitForMainApp(ctx.page);
  });

  test.afterEach(async () => {
    await closeApp(ctx);
  });

  test('multi-select with Shift+Click and bulk move in FolderView', async () => {
    await createFolder(ctx.page, 'Bulk Source');
    await createFolder(ctx.page, 'Bulk Destination');
    await openFolder(ctx.page, 'Bulk Source');
    await createItem(ctx.page, 'Bulk One');
    await createItem(ctx.page, 'Bulk Two');
    await createItem(ctx.page, 'Bulk Three');

    const firstRow = ctx.page.locator('button[draggable="true"]:has-text("Bulk One")').first();
    const thirdRow = ctx.page.locator('button[draggable="true"]:has-text("Bulk Three")').first();

    // Shift+Click anchors selection on the first row, then selects the range.
    await firstRow.click({ modifiers: ['Shift'] });
    await thirdRow.click({ modifiers: ['Shift'] });
    await expect(ctx.page.getByText('3 items selected')).toBeVisible({ timeout: 5000 });

    await ctx.page.locator('button:has-text("Move to Folder")').first().click();
    const moveDialog = ctx.page.getByRole('dialog', { name: 'Move to Folder' });
    await expect(moveDialog).toBeVisible({ timeout: 5000 });
    await moveDialog.locator('button:has-text("Bulk Destination")').first().click();

    await expect(ctx.page.getByText('Moved 3 items to Bulk Destination').first()).toBeVisible({
      timeout: 5000,
    });

    const destinationId = await getFolderIdByName(ctx.page, 'Bulk Destination');
    const movedItems = await getItemsByTitle(ctx.page, ['Bulk One', 'Bulk Two', 'Bulk Three']);
    expect(movedItems).toHaveLength(3);
    expect(movedItems.every((item) => item.folderId === destinationId)).toBe(true);

    // Destination folder lists all three moved items.
    await openFolder(ctx.page, 'Bulk Destination');
    await expect(
      ctx.page.locator('button[draggable="true"]:has-text("Bulk One")').first(),
    ).toBeVisible({ timeout: 5000 });
    await expect(
      ctx.page.locator('button[draggable="true"]:has-text("Bulk Three")').first(),
    ).toBeVisible({ timeout: 5000 });
  });

  test('HomeView shortcuts navigate to Recently Updated item and Recovery Kit setup', async () => {
    await createFolder(ctx.page, 'Home Folder');
    await openFolder(ctx.page, 'Home Folder');
    await createItem(ctx.page, 'Recent Home Entry');

    const item = (await getItemsByTitle(ctx.page, ['Recent Home Entry']))[0];
    await ctx.page.evaluate(async (itemId) => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      await electron.items.update(itemId, { username: 'recent@example.com' });
    }, item.id);

    await ctx.page.locator('button[aria-label="Go to home"]').first().click();
    await expect(ctx.page.locator('h1:has-text("Home")').first()).toBeVisible({ timeout: 5000 });
    await expect(ctx.page.getByText('Recently Updated')).toBeVisible();
    await expect(ctx.page.getByText('Recent Home Entry').first()).toBeVisible({ timeout: 5000 });

    // Clicking a Recently Updated item opens its detail view.
    await ctx.page.getByText('Recent Home Entry').first().click();
    await expect(ctx.page.locator('input[placeholder="Untitled"]').first()).toHaveValue(
      'Recent Home Entry',
      { timeout: 5000 },
    );

    // Return home and follow the Recovery Kit banner shortcut to Settings.
    await ctx.page.locator('button[aria-label="Go to home"]').first().click();
    const setUpButton = ctx.page.getByRole('button', { name: 'Set Up' });
    await expect(setUpButton).toBeVisible({ timeout: 5000 });
    await setUpButton.click();
    await expect(ctx.page.locator('nav button:has-text("General")').first()).toBeVisible({
      timeout: 5000,
    });
  });

  test('QuickFind tag result opens the tag view filtered by that tag', async () => {
    await createFolder(ctx.page, 'Tag Folder');
    await openFolder(ctx.page, 'Tag Folder');
    await createItem(ctx.page, 'Tagged Entry');

    await ctx.page.evaluate(async () => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      const tag = await electron.tags.create('e2etag');
      const result = await electron.items.getAll();
      const target = result.data.find((entry) => entry.title === 'Tagged Entry');
      if (!target) {
        throw new Error('Tagged Entry not found');
      }
      await electron.tags.attach(target.id, tag.id);
    });

    await quickFind(ctx.page, 'e2etag');
    const tagResult = ctx.page
      .locator('[role="dialog"] button')
      .filter({ has: ctx.page.locator('p', { hasText: /^Tag$/ }) })
      .first();
    await expect(tagResult).toBeVisible({ timeout: 5000 });
    await tagResult.click();

    await expect(ctx.page.locator('h1:has-text("#e2etag")').first()).toBeVisible({
      timeout: 5000,
    });
    await expect(
      ctx.page.locator('button[draggable="true"]:has-text("Tagged Entry")').first(),
    ).toBeVisible({ timeout: 5000 });
  });
});
