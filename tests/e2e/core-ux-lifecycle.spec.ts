import { test, expect } from '@playwright/test';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  launchApp,
  closeApp,
  waitForLockScreen,
  fillMasterPassword,
  waitForMainApp,
} from './helpers';
import type { E2EContext } from './helpers';
import type { Page } from 'playwright';

const MASTER_PASSWORD = 'E2ECoreUx!P@ssw0rd2024';

/** Shape of the Electron preload API used directly from page.evaluate calls. */
interface PageElectron {
  app: {
    getLifecyclePrefs: () => Promise<{
      success: boolean;
      data: { closeToTray: boolean; startMinimized: boolean; launchAtStartup: boolean };
    }>;
  };
  folders: {
    getTree: () => Promise<{
      success: boolean;
      data: Array<{ id: string; name: string }>;
    }>;
  };
  items: {
    getAll: () => Promise<{
      success: boolean;
      data: Array<{
        id: string;
        title: string;
        folderId: string;
        isFavorite: boolean;
      }>;
    }>;
    getById: (id: string) => Promise<{
      success: boolean;
      data: { id: string; password: string } | null;
    }>;
    toggleFavorite: (id: string) => Promise<{ success: boolean }>;
  };
  files: {
    attach: (itemId: string, filePath: string) => Promise<{ success: boolean; error?: string }>;
  };
}

/** Create a folder through the sidebar "New Folder" inline form. */
async function createFolder(page: Page, name: string): Promise<void> {
  await page.locator('button[aria-label="New Folder"]').click();
  const input = page.locator('input[placeholder="Vault name..."]');
  await input.fill(name);
  await input.press('Enter');
  await expect(page.locator(`[role="treeitem"]:has-text("${name}")`).first()).toBeVisible({
    timeout: 5000,
  });
}

/** Select a folder in the sidebar and wait for its item list to open. */
async function openFolder(page: Page, name: string): Promise<void> {
  const treeItem = page.locator(`[role="treeitem"]:has-text("${name}")`).first();
  // Creating a folder already selects it; clicking it again would toggle it off.
  if ((await treeItem.getAttribute('aria-selected')) !== 'true') {
    await treeItem.click();
  }
  await expect(page.locator('button:has-text("New Item")').first()).toBeVisible({
    timeout: 5000,
  });
}

/** Create a new item in the currently selected folder and set its title. */
async function createItem(page: Page, title: string): Promise<void> {
  await page.locator('button:has-text("New Item")').first().click();
  const titleInput = page.locator('input[placeholder="Untitled"]').first();
  const editButton = page.locator('button:has-text("Edit")').first();
  await page
    .locator('input[placeholder="Untitled"], button:has-text("Edit")')
    .first()
    .waitFor({ state: 'visible', timeout: 5000 });
  if (!(await titleInput.isVisible())) {
    await editButton.click();
  }
  await expect(titleInput).toBeVisible({ timeout: 5000 });
  await titleInput.fill(title);
  await titleInput.blur();
  await expect(page.locator(`button[draggable="true"]:has-text("${title}")`).first()).toBeVisible({
    timeout: 5000,
  });
}

async function getItemByTitle(
  page: Page,
  title: string,
): Promise<{ id: string; folderId: string; isFavorite: boolean }> {
  return await page.evaluate(async (wantedTitle) => {
    const electron = (window as unknown as { electron: PageElectron }).electron;
    const result = await electron.items.getAll();
    const item = result.data.find((entry) => entry.title === wantedTitle);
    if (!item) {
      throw new Error(`Item not found: ${wantedTitle}`);
    }
    return { id: item.id, folderId: item.folderId, isFavorite: item.isFavorite };
  }, title);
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

async function getItemPassword(page: Page, id: string): Promise<string | undefined> {
  return await page.evaluate(async (itemId) => {
    const electron = (window as unknown as { electron: PageElectron }).electron;
    const result = await electron.items.getById(itemId);
    return result.data?.password;
  }, id);
}

test.describe('Core UX & Lifecycle E2E (Fase 6)', () => {
  let ctx: E2EContext;
  let appClosed = false;

  test.beforeEach(async () => {
    appClosed = false;
    ctx = await launchApp();
    await waitForLockScreen(ctx.page);
    await fillMasterPassword(ctx.page, MASTER_PASSWORD);
    await waitForMainApp(ctx.page);
  });

  test.afterEach(async () => {
    if (!appClosed) {
      await closeApp(ctx);
    }
  });

  // =========================================================================
  // Close-to-tray + tray quit
  // =========================================================================
  test('should hide the window to tray on close and quit cleanly from the tray', async () => {
    const prefs = await ctx.page.evaluate(async () => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      return await electron.app.getLifecyclePrefs();
    });
    expect(prefs.success).toBe(true);
    expect(prefs.data.closeToTray).toBe(true);

    // Custom title bar close button (same action as the native close event).
    await ctx.page.locator('button[aria-label="Close"]').first().click();

    // Window is hidden but not destroyed while the process stays alive.
    await expect
      .poll(
        async () =>
          await ctx.app.evaluate(({ BrowserWindow }) => {
            const win = BrowserWindow.getAllWindows()[0];
            return win ? win.isVisible() : null;
          }),
        { timeout: 5000 },
      )
      .toBe(false);

    const windowState = await ctx.app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      return win ? { destroyed: win.isDestroyed() } : null;
    });
    expect(windowState).toEqual({ destroyed: false });

    // Renderer process is still alive while hidden in the tray.
    expect(await ctx.page.evaluate(() => 1 + 1)).toBe(2);

    // The tray "Quit" menu item calls app.quit(); verify it exits cleanly
    // instead of being intercepted by the close-to-tray handler.
    const closed = ctx.app.waitForEvent('close', { timeout: 10000 });
    await ctx.app.evaluate(({ app }) => {
      app.quit();
    });
    await closed;
    appClosed = true;
  });

  // =========================================================================
  // Preview attachment in memory + lock purges temp/
  // =========================================================================
  test('should preview an attachment in memory and purge temp/ on lock', async () => {
    await createFolder(ctx.page, 'Attachments');
    await openFolder(ctx.page, 'Attachments');
    await createItem(ctx.page, 'Bank Note');
    const item = await getItemByTitle(ctx.page, 'Bank Note');

    // Prepare a source file outside the app and attach it via the files IPC.
    const sourceDir = join(tmpdir(), `securepass-e2e-${Date.now()}`);
    mkdirSync(sourceDir, { recursive: true });
    const sourcePath = join(sourceDir, 'secret-note.txt');
    writeFileSync(sourcePath, 'E2E secret attachment body', 'utf8');

    const attachResult = await ctx.page.evaluate(
      async ({ itemId, filePath }) => {
        const electron = (window as unknown as { electron: PageElectron }).electron;
        return await electron.files.attach(itemId, filePath);
      },
      { itemId: item.id, filePath: sourcePath },
    );
    expect(attachResult.success).toBe(true);

    // Re-open the item so ItemDetailView refetches its attachment list.
    const itemRow = ctx.page.locator('button[draggable="true"]:has-text("Bank Note")').first();
    await itemRow.click();
    await expect(itemRow).toBeVisible();
    await itemRow.click();
    await expect(ctx.page.locator('button[aria-label="Preview secret-note.txt"]')).toBeVisible({
      timeout: 5000,
    });

    // Seed a plaintext leftover in temp/ to verify lock purges it.
    const tempDir = join(ctx.userDataDir, 'temp');
    mkdirSync(tempDir, { recursive: true });
    const leftoverPath = join(tempDir, 'leftover-crash.tmp');
    writeFileSync(leftoverPath, 'plaintext leftover', 'utf8');
    const beforePreview = readdirSync(tempDir).sort();
    expect(beforePreview).toEqual(['leftover-crash.tmp']);

    // Preview renders decrypted text from RAM and writes nothing to temp/.
    await ctx.page.locator('button[aria-label="Preview secret-note.txt"]').click();
    const dialog = ctx.page.getByRole('dialog', { name: 'Attachment Preview' });
    await expect(dialog).toBeVisible({ timeout: 5000 });
    await expect(dialog.locator('pre')).toContainText('E2E secret attachment body');
    expect(readdirSync(tempDir).sort()).toEqual(beforePreview);

    await dialog.locator('button[aria-label="Close"]').click();
    await expect(dialog).toBeHidden();

    // Locking the vault wipes the leftover plaintext file from temp/.
    await ctx.page.locator('button[aria-label="Lock vault"]').first().click();
    await waitForLockScreen(ctx.page);
    expect(readdirSync(tempDir)).toEqual([]);
  });

  // =========================================================================
  // Drag-and-drop move item + Favorites / Tags filters
  // =========================================================================
  test('should move an item via drag-and-drop and filter by Favorites and Tags', async () => {
    await createFolder(ctx.page, 'Source');
    await createFolder(ctx.page, 'Destination');
    await openFolder(ctx.page, 'Source');
    await createItem(ctx.page, 'Movable Item');
    const item = await getItemByTitle(ctx.page, 'Movable Item');
    const destinationId = await getFolderIdByName(ctx.page, 'Destination');

    // Attach a tag through the item detail tag picker (edit mode is active).
    await ctx.page.locator('button:has-text("Add tag")').first().click();
    await ctx.page.locator('button:has-text("Create new tag")').first().click();
    const tagInput = ctx.page.locator('input[placeholder="Tag name..."]').first();
    await tagInput.fill('finance');
    await ctx.page.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(ctx.page.locator('button[aria-label="Remove tag finance"]')).toBeVisible({
      timeout: 5000,
    });

    // Drag the item row from the center list onto the Destination tree item.
    const dragResult = await ctx.page.evaluate(
      ({ itemTitle, targetFolderName }) => {
        const source = Array.from(
          document.querySelectorAll<HTMLButtonElement>('button[draggable="true"]'),
        ).find((el) => (el.textContent ?? '').includes(itemTitle));
        const target = Array.from(document.querySelectorAll<HTMLElement>('[role="treeitem"]')).find(
          (el) => (el.textContent ?? '').includes(targetFolderName),
        );
        if (!source || !target) {
          return { ok: false, payload: '' };
        }
        const dataTransfer = new DataTransfer();
        source.dispatchEvent(
          new DragEvent('dragstart', {
            bubbles: true,
            cancelable: true,
            dataTransfer,
          }),
        );
        target.dispatchEvent(
          new DragEvent('dragover', {
            bubbles: true,
            cancelable: true,
            dataTransfer,
          }),
        );
        target.dispatchEvent(
          new DragEvent('drop', {
            bubbles: true,
            cancelable: true,
            dataTransfer,
          }),
        );
        source.dispatchEvent(
          new DragEvent('dragend', {
            bubbles: true,
            cancelable: true,
            dataTransfer,
          }),
        );
        return {
          ok: true,
          payload: dataTransfer.getData('application/x-securepass-drag'),
        };
      },
      { itemTitle: 'Movable Item', targetFolderName: 'Destination' },
    );
    expect(dragResult.ok).toBe(true);
    expect(dragResult.payload).toContain(item.id);

    await expect(ctx.page.getByText('Moved to Destination').first()).toBeVisible({
      timeout: 5000,
    });
    const movedItem = await getItemByTitle(ctx.page, 'Movable Item');
    expect(movedItem.folderId).toBe(destinationId);

    // The moved item leaves the Source list and appears in Destination.
    await expect(ctx.page.locator('button[draggable="true"]:has-text("Movable Item")')).toHaveCount(
      0,
    );
    await openFolder(ctx.page, 'Destination');
    await expect(
      ctx.page.locator('button[draggable="true"]:has-text("Movable Item")').first(),
    ).toBeVisible({ timeout: 5000 });

    // Mark the item as favorite via IPC, then verify the Favorites filter.
    const favoriteResult = await ctx.page.evaluate(async (itemId) => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      return await electron.items.toggleFavorite(itemId);
    }, item.id);
    expect(favoriteResult.success).toBe(true);

    await ctx.page.locator('aside button:has-text("Favorites")').first().click();
    await expect(ctx.page.locator('h1:has-text("Favorites")').first()).toBeVisible({
      timeout: 5000,
    });
    await expect(
      ctx.page.locator('button[draggable="true"]:has-text("Movable Item")').first(),
    ).toBeVisible({ timeout: 5000 });

    // Verify the Tags filter shows the tagged item.
    const tagButton = ctx.page.locator('aside button:has-text("finance")').first();
    await expect(tagButton).toBeVisible({ timeout: 5000 });
    await tagButton.click();
    await expect(ctx.page.locator('h1:has-text("#finance")').first()).toBeVisible({
      timeout: 5000,
    });
    await expect(
      ctx.page.locator('button[draggable="true"]:has-text("Movable Item")').first(),
    ).toBeVisible({ timeout: 5000 });
  });

  // =========================================================================
  // Generate passphrase in modal and use it on a new item
  // =========================================================================
  test('should generate a passphrase and apply it to a new item', async () => {
    await createFolder(ctx.page, 'Passphrases');
    await openFolder(ctx.page, 'Passphrases');
    await createItem(ctx.page, 'Passphrase Login');
    const item = await getItemByTitle(ctx.page, 'Passphrase Login');

    await ctx.page.locator('button:has-text("Generate Password")').first().click();
    const generator = ctx.page.getByRole('dialog', { name: 'Password Generator' });
    await expect(generator).toBeVisible({ timeout: 5000 });

    const passphraseTab = generator.getByRole('button', { name: 'Passphrase' });
    await passphraseTab.click();
    await expect(passphraseTab).toHaveAttribute('aria-pressed', 'true');
    // Use a separator that cannot occur inside an EFF word (notably "yo-yo").
    await generator.getByLabel('Separator').selectOption('.');

    const valueEl = generator.locator('span.font-mono.select-all');
    await expect(valueEl).not.toHaveText('', { timeout: 5000 });
    const firstPassphrase = ((await valueEl.textContent()) ?? '').trim();
    const words = firstPassphrase.split('.');
    expect(words.length).toBe(5);
    expect(words.every((word) => word.length > 0)).toBe(true);
    expect(firstPassphrase).toMatch(/\d/);

    // Regenerate produces a fresh passphrase.
    await generator.getByRole('button', { name: 'Regenerate' }).click();
    await expect(valueEl).not.toHaveText(firstPassphrase);
    const passphrase = ((await valueEl.textContent()) ?? '').trim();
    expect(passphrase).not.toBe(firstPassphrase);
    expect(passphrase.split('.').length).toBe(5);

    // Apply it to the item.
    await generator.getByRole('button', { name: 'Use password' }).click();
    await expect(generator).toBeHidden();

    const passwordInput = ctx.page.locator('input[placeholder="Enter password"]').first();
    await expect(passwordInput).toHaveValue(passphrase, { timeout: 5000 });
    await expect.poll(async () => await getItemPassword(ctx.page, item.id)).toBe(passphrase);
  });
});
