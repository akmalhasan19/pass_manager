/**
 * v16-usage-tracking-masked-notes-cross-vault.spec.ts
 *
 * E2E Playwright suite for SecurePass Manager v0.16.0 (Fase 4 / Task 4.3):
 *  1. Local usage tracking — copying an item's password records usage
 *     (useCount/lastUsedAt), the Settings privacy panel toggles tracking and
 *     persists the dormant-account threshold, and "Reset Usage History"
 *     clears the counters.
 *  2. Masked secret notes — a `data-secret="true"` span in Rich Text Notes
 *     is blurred in read-only view, reveals on click with a 1-click
 *     "Copy Secret" button that copies the exact secret, re-masks on the next
 *     click, and is excluded from the search index.
 *  3. Cross-vault transfer — with two vaults, the "Copy / Move to Vault..."
 *     modal copies one item to the first vault and moves another item into a
 *     chosen target folder (source lands in Trash); switching to the target
 *     vault verifies both items are present with the expected folders and
 *     that the masked secret in Notes survived re-encryption.
 *
 * Every launch uses the isolated launcher in helpers.ts (fresh userData
 * unless a test explicitly reuses `ctx.userDataDir`), so no real vault data
 * is ever touched.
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

const MASTER_PASSWORD = 'E2Ev16!Vault#Pass2026';
const VAULT_A_NAME = 'Default Vault';
const VAULT_B_NAME = 'Vault Bravo';

const USAGE_FOLDER = 'Usage E2E Folder';
const USAGE_ITEM_TITLE = 'Usage E2E Login';
const USAGE_ITEM_PASSWORD = 'UsagePass!2026';

const NOTES_FOLDER = 'Notes E2E Folder';
const NOTES_ITEM_TITLE = 'Masked Notes E2E Login';
const SECRET_VALUE = 'SECRET-RECOVERY-CODE-1234';
const NOTES_HTML = `<p>Recovery codes: <span data-secret="true">${SECRET_VALUE}</span> end</p>`;

const TRANSFER_FOLDER = 'Transfer Source E2E';
const COPY_ITEM_TITLE = 'Copy Login E2E';
const COPY_ITEM_PASSWORD = 'CopyLogin!Pass2026';
const COPY_SECRET_VALUE = 'COPY-SECRET-5678';
const COPY_ITEM_NOTES = `<p>Copied notes: <span data-secret="true">${COPY_SECRET_VALUE}</span> end</p>`;
const MOVE_ITEM_TITLE = 'Move Login E2E';
const MOVE_ITEM_PASSWORD = 'MoveLogin!Pass2026';

interface IpcResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
}

interface VaultListEntry {
  id: string;
  name: string;
  isDefault?: boolean;
}

interface FolderNode {
  id: string;
  name: string;
  children?: FolderNode[];
}

interface ItemRow {
  id: string;
  title: string;
  folderId: string;
  username?: string;
  password?: string;
  notes?: string | null;
  useCount?: number;
  lastUsedAt?: number | null;
}

interface SearchResultRow {
  type: string;
  id: string;
  title: string;
}

/** Minimal shape of the preload bridge used by this spec. */
interface PageElectron {
  vaults: {
    list: () => Promise<IpcResult<VaultListEntry[]>>;
    create: (params: {
      name: string;
      masterPassword: string;
    }) => Promise<IpcResult<VaultListEntry>>;
  };
  folders: {
    create: (parentId: string | null, name: string) => Promise<IpcResult<FolderNode>>;
    getTree: () => Promise<IpcResult<FolderNode[]>>;
  };
  items: {
    create: (
      folderId: string,
      fields: {
        title: string;
        username?: string;
        password?: string;
        url?: string;
        notes?: string;
      },
    ) => Promise<IpcResult<ItemRow>>;
    getAll: () => Promise<IpcResult<ItemRow[]>>;
    getById: (id: string) => Promise<IpcResult<ItemRow>>;
    delete: (id: string) => Promise<IpcResult<void>>;
  };
  settings: {
    get: (key: string) => Promise<IpcResult<string | null>>;
    set: (key: string, value: string) => Promise<IpcResult<void>>;
  };
  trash: {
    get: () => Promise<IpcResult<Array<{ id: string; originalId: string; title: string }>>>;
    permanentDelete: (id: string) => Promise<IpcResult<void>>;
  };
  search: {
    items: (query: string) => Promise<IpcResult<SearchResultRow[]>>;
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
 * Navigate back to a folder's item list from any view. When the Breadcrumb
 * is hidden (Settings/Health), clicking the already-selected folder toggles
 * back to Home first; then a normal click opens the folder.
 */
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

/** Seed an item into an existing (UI-created) folder via the preload bridge. */
async function seedFolderAndItem(
  page: Page,
  folderName: string,
  fields: {
    title: string;
    username?: string;
    password?: string;
    notes?: string;
  },
): Promise<{ folderId: string; itemId: string }> {
  return await page.evaluate(
    async ({ folderName: targetFolder, itemFields }) => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      const tree = await electron.folders.getTree();
      if (!tree.success || !tree.data) {
        throw new Error(`Failed to load folder tree: ${tree.error ?? 'unknown'}`);
      }
      const findFolder = (nodes: FolderNode[]): FolderNode | null => {
        for (const node of nodes) {
          if (node.name === targetFolder) return node;
          const found = findFolder(node.children ?? []);
          if (found) return found;
        }
        return null;
      };
      const folder = findFolder(tree.data);
      if (!folder) {
        throw new Error(`Folder ${targetFolder} not found in tree`);
      }
      const item = await electron.items.create(folder.id, itemFields);
      if (!item.success || !item.data) {
        throw new Error(`Failed to create item ${itemFields.title}: ${item.error ?? 'unknown'}`);
      }
      return { folderId: folder.id, itemId: item.data.id };
    },
    { folderName, itemFields: fields },
  );
}

test.describe('v0.16.0 E2E: Usage Tracking, Masked Secret Notes & Cross-Vault Transfer', () => {
  test.describe.configure({ timeout: 120_000 });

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
  // Scenario 1: usage tracking UI — copy records usage, Settings privacy
  // controls persist, and Reset Usage History clears counters.
  // =========================================================================
  test('records usage on copy and manages tracking settings from Settings', async () => {
    const { page } = await launchAndUnlock();

    await createFolder(page, USAGE_FOLDER);

    const { itemId } = await seedFolderAndItem(page, USAGE_FOLDER, {
      title: USAGE_ITEM_TITLE,
      username: 'usage@example.com',
      password: USAGE_ITEM_PASSWORD,
    });

    await refreshFolderItems(page, USAGE_FOLDER);
    await openItemFromFolder(page, USAGE_ITEM_TITLE);

    await page.locator('button[aria-label="Copy password"]').first().click();

    // Usage is buffered in RAM and flushed on a 2s debounce; poll until the
    // encrypted DB shows the recorded use.
    await expect
      .poll(
        async () =>
          page.evaluate(async (id) => {
            const electron = (window as unknown as { electron: PageElectron }).electron;
            const result = await electron.items.getById(id);
            return {
              useCount: result.data?.useCount ?? 0,
              lastUsedAt: result.data?.lastUsedAt ?? null,
            };
          }, itemId),
        { timeout: 15000 },
      )
      .toMatchObject({ useCount: 1 });

    // Home's "Recently Updated" list should surface the used item.
    await refreshFolderItems(page, USAGE_FOLDER);
    await page
      .locator('nav[aria-label="Breadcrumb"] button[aria-label="Go to home"]')
      .first()
      .click();
    const recentSection = page.locator('section').filter({ hasText: 'Recently Updated' }).first();
    await expect(recentSection).toBeVisible({ timeout: 10000 });
    await expect(recentSection.getByText(USAGE_ITEM_TITLE).first()).toBeVisible({ timeout: 10000 });

    // Settings opens on General, which contains the Local usage tracking panel.
    await page.locator('button:has-text("Settings")').first().click();
    await expect(page.getByText('Local usage tracking', { exact: true })).toBeVisible({
      timeout: 10000,
    });

    const trackCheckbox = page
      .locator('label')
      .filter({ hasText: 'Track local item usage' })
      .locator('input[type="checkbox"]')
      .first();
    await expect(trackCheckbox).toBeVisible({ timeout: 10000 });
    await expect(trackCheckbox).toBeChecked();

    // Dormant threshold selection persists to the vault settings.
    const dormantSelect = page.locator('#dormant-account-days');
    await expect(dormantSelect).toBeVisible();
    await dormantSelect.selectOption('730');
    await expect
      .poll(
        async () =>
          page.evaluate(async () => {
            const electron = (window as unknown as { electron: PageElectron }).electron;
            return (await electron.settings.get('dormantAccountDays')).data ?? null;
          }),
        { timeout: 10000 },
      )
      .toBe('730');

    // Toggling tracking off/on persists the privacy preference.
    await trackCheckbox.uncheck();
    await expect
      .poll(
        async () =>
          page.evaluate(async () => {
            const electron = (window as unknown as { electron: PageElectron }).electron;
            return (await electron.settings.get('trackItemUsage')).data ?? null;
          }),
        { timeout: 10000 },
      )
      .toBe('false');
    await expect(trackCheckbox).not.toBeChecked();

    await trackCheckbox.check();
    await expect
      .poll(
        async () =>
          page.evaluate(async () => {
            const electron = (window as unknown as { electron: PageElectron }).electron;
            return (await electron.settings.get('trackItemUsage')).data ?? null;
          }),
        { timeout: 10000 },
      )
      .toBe('true');

    // Reset Usage History -> confirm dialog -> status message -> DB cleared.
    await page.locator('button:has-text("Reset Usage History")').first().click();
    const confirmDialog = page.getByRole('dialog', { name: 'Reset usage history?' });
    await expect(confirmDialog).toBeVisible({ timeout: 10000 });
    await confirmDialog.getByRole('button', { name: 'Reset', exact: true }).click();
    await expect(confirmDialog).toBeHidden({ timeout: 10000 });
    await expect(
      page.getByRole('status').filter({ hasText: 'Usage history cleared.' }).first(),
    ).toBeVisible({ timeout: 10000 });

    await expect
      .poll(
        async () =>
          page.evaluate(async (id) => {
            const electron = (window as unknown as { electron: PageElectron }).electron;
            const result = await electron.items.getById(id);
            return {
              useCount: result.data?.useCount ?? -1,
              lastUsedAt: result.data?.lastUsedAt ?? null,
            };
          }, itemId),
        { timeout: 10000 },
      )
      .toEqual({ useCount: 0, lastUsedAt: null });

    await dismissDebugPanelIfOpen(page);
  });

  // =========================================================================
  // Scenario 2: masked secret block in Notes — blurred by default, reveal on
  // click, 1-click secure copy, re-mask, and search-index exclusion.
  // =========================================================================
  test('masks secret notes in view mode, reveals and copies on demand, and hides from search', async () => {
    const { page } = await launchAndUnlock();

    await createFolder(page, NOTES_FOLDER);
    const { itemId } = await seedFolderAndItem(page, NOTES_FOLDER, {
      title: NOTES_ITEM_TITLE,
      username: 'notes@example.com',
      password: 'NotesPass!2026',
      notes: NOTES_HTML,
    });

    await refreshFolderItems(page, NOTES_FOLDER);
    await openItemFromFolder(page, NOTES_ITEM_TITLE);

    // Read-only Rich Text Editor renders the notes with the secret masked.
    const wrapper = page.locator('.rich-text-editor-wrapper.secret-view-mode').first();
    await expect(wrapper).toBeVisible({ timeout: 10000 });
    const secretSpan = wrapper.locator('.notion-secret-span').first();
    await expect(secretSpan).toBeVisible({ timeout: 10000 });
    await expect(secretSpan).toContainText(SECRET_VALUE);
    await expect(secretSpan).not.toHaveClass(/is-revealed/);
    const maskedFilter = await secretSpan.evaluate((el) => getComputedStyle(el).filter);
    expect(maskedFilter).toContain('blur');

    // Search index must not match the secret text, but still matches the
    // public part of the same notes.
    const secretSearch = await page.evaluate(async (secret) => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      const result = await electron.search.items(secret);
      return (result.data ?? []).filter((entry) => entry.type === 'item').map((e) => e.title);
    }, SECRET_VALUE);
    expect(secretSearch).not.toContain(NOTES_ITEM_TITLE);

    const publicSearch = await page.evaluate(async () => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      const result = await electron.search.items('Recovery codes');
      return (result.data ?? []).filter((entry) => entry.type === 'item').map((e) => e.title);
    });
    expect(publicSearch).toContain(NOTES_ITEM_TITLE);

    // Clicking the span reveals it and shows the inline Copy Secret button.
    await secretSpan.click();
    await expect(secretSpan).toHaveClass(/is-revealed/);
    const copyButton = secretSpan.locator('button[data-secret-copy="true"]');
    await expect(copyButton).toBeVisible();
    await expect(copyButton).toHaveText('Copy Secret');
    const revealedFilter = await secretSpan.evaluate((el) => getComputedStyle(el).filter);
    expect(revealedFilter).toBe('none');

    // 1-click copy puts the exact secret (without the button label) on the
    // OS clipboard and records item usage.
    await copyButton.click();
    await expect
      .poll(async () => await ctx!.app.evaluate(({ clipboard }) => clipboard.readText()), {
        timeout: 10000,
      })
      .toBe(SECRET_VALUE);

    await expect
      .poll(
        async () =>
          page.evaluate(async (id) => {
            const electron = (window as unknown as { electron: PageElectron }).electron;
            const result = await electron.items.getById(id);
            return result.data?.useCount ?? 0;
          }, itemId),
        { timeout: 15000 },
      )
      .toBeGreaterThanOrEqual(1);

    // A second click on the span itself (not the button) re-masks it.
    await secretSpan.evaluate((el) => (el as HTMLElement).click());
    await expect(secretSpan).not.toHaveClass(/is-revealed/);
    await expect(secretSpan.locator('button[data-secret-copy="true"]')).toHaveCount(0);
    const remaskedFilter = await secretSpan.evaluate((el) => getComputedStyle(el).filter);
    expect(remaskedFilter).toContain('blur');

    await dismissDebugPanelIfOpen(page);
  });

  // =========================================================================
  // Scenario 3: cross-vault copy & move through the modal UI across two real
  // vaults, then switch to the target vault to verify the result.
  // =========================================================================
  test('copies and moves items across vaults and verifies them in the target vault', async () => {
    const { page } = await launchAndUnlock();

    // Source vault (Default Vault) setup through the UI.
    await createFolder(page, TRANSFER_FOLDER);
    const { itemId: copyItemId, folderId: sourceFolderId } = await seedFolderAndItem(
      page,
      TRANSFER_FOLDER,
      {
        title: COPY_ITEM_TITLE,
        username: 'copy@example.com',
        password: COPY_ITEM_PASSWORD,
        notes: COPY_ITEM_NOTES,
      },
    );
    const moveSeed = await page.evaluate(
      async ({ folderId, title, password }) => {
        const electron = (window as unknown as { electron: PageElectron }).electron;
        const created = await electron.items.create(folderId, {
          title,
          username: 'move@example.com',
          password,
        });
        if (!created.success || !created.data) {
          throw new Error(`Failed to create ${title}: ${created.error ?? 'unknown'}`);
        }
        return created.data.id;
      },
      { folderId: sourceFolderId, title: MOVE_ITEM_TITLE, password: MOVE_ITEM_PASSWORD },
    );

    // Create the second vault and its "Inbox" folder through the bridge.
    // VAULT_CREATE unlocks the new vault, so the main process active vault is
    // now Vault Bravo and the folder lands there.
    await page.evaluate(
      async ({ vaultName, masterPassword }) => {
        const electron = (window as unknown as { electron: PageElectron }).electron;
        const created = await electron.vaults.create({
          name: vaultName,
          masterPassword,
        });
        if (!created.success || !created.data) {
          throw new Error(`Failed to create vault: ${created.error ?? 'unknown'}`);
        }
        const folder = await electron.folders.create(null, 'Inbox');
        if (!folder.success || !folder.data) {
          throw new Error(`Failed to create Inbox folder: ${folder.error ?? 'unknown'}`);
        }
        // Folder creation alone is not flushed to disk; an item write on the
        // active vault calls saveDatabase() and persists the new folder too.
        const anchor = await electron.items.create(folder.data.id, {
          title: 'Inbox Persist Anchor',
          password: 'Anchor!Pass2026',
        });
        if (!anchor.success || !anchor.data) {
          throw new Error(`Failed to persist Inbox folder: ${anchor.error ?? 'unknown'}`);
        }
        const removed = await electron.items.delete(anchor.data.id);
        if (!removed.success) {
          throw new Error(`Failed to delete anchor item: ${removed.error ?? 'unknown'}`);
        }
        const trash = await electron.trash.get();
        const entry = (trash.data ?? []).find((item) => item.originalId === anchor.data!.id);
        if (!entry) {
          throw new Error('Anchor item not found in target trash');
        }
        const purged = await electron.trash.permanentDelete(entry.id);
        if (!purged.success) {
          throw new Error(`Failed to purge anchor item: ${purged.error ?? 'unknown'}`);
        }
      },
      { vaultName: VAULT_B_NAME, masterPassword: MASTER_PASSWORD },
    );

    // Restart against the same userData dir so the renderer sees both vaults.
    const userDataDir = ctx!.userDataDir;
    await closeApp(ctx!);
    ctx = null;
    const relaunched = await launchApp({ userDataDir });
    ctx = relaunched;
    const page2 = relaunched.page;
    await waitForLockScreen(page2);

    // Pick the source vault on the lock screen selector, then unlock it.
    const vaultCombobox = page2.locator('button[role="combobox"][aria-haspopup="listbox"]').first();
    await expect(vaultCombobox).toBeVisible({ timeout: 10000 });
    await vaultCombobox.click();
    await page2.locator('[role="option"]').filter({ hasText: VAULT_A_NAME }).first().click();
    await fillMasterPassword(page2, MASTER_PASSWORD);
    await waitForMainApp(page2);

    // --- Copy flow (default target folder "Transferred Items") ---
    await openFolder(page2, TRANSFER_FOLDER);
    await openItemFromFolder(page2, COPY_ITEM_TITLE);

    const transferButton = page2.locator('button[aria-label="Copy / Move to Vault..."]').first();
    await expect(transferButton).toBeVisible({ timeout: 10000 });
    await transferButton.click();

    const copyModal = page2.getByRole('dialog', { name: 'Transfer to Another Vault' });
    await expect(copyModal).toBeVisible({ timeout: 10000 });
    await copyModal.locator('select').selectOption({ label: VAULT_B_NAME });
    await copyModal.locator('input[type="password"]').fill(MASTER_PASSWORD);
    await copyModal.getByRole('button', { name: 'Unlock Target' }).click();
    await expect(copyModal.getByText(`Target vault unlocked: "${VAULT_B_NAME}"`)).toBeVisible({
      timeout: 15000,
    });
    await copyModal.getByRole('button', { name: 'Copy Items', exact: true }).click();
    await expect(copyModal).toBeHidden({ timeout: 15000 });
    await expect(
      page2
        .getByRole('status')
        .filter({ hasText: 'Copied 1 item(s) to the target vault.' })
        .first(),
    ).toBeVisible({ timeout: 10000 });

    // Source item still exists after a copy.
    const copyStillInSource = await page2.evaluate(async (id) => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      const result = await electron.items.getById(id);
      return result.success && Boolean(result.data);
    }, copyItemId);
    expect(copyStillInSource).toBe(true);

    // --- Move flow (move to the "Inbox" folder, then Trash) ---
    await refreshFolderItems(page2, TRANSFER_FOLDER);
    await openItemFromFolder(page2, MOVE_ITEM_TITLE);
    await expect(transferButton).toBeVisible({ timeout: 10000 });
    await transferButton.click();

    const moveModal = page2.getByRole('dialog', { name: 'Transfer to Another Vault' });
    await expect(moveModal).toBeVisible({ timeout: 10000 });
    await moveModal.locator('select').selectOption({ label: VAULT_B_NAME });
    await moveModal.locator('input[type="password"]').fill(MASTER_PASSWORD);
    await moveModal.getByRole('button', { name: 'Unlock Target' }).click();
    await expect(moveModal.getByText(`Target vault unlocked: "${VAULT_B_NAME}"`)).toBeVisible({
      timeout: 15000,
    });

    await moveModal
      .locator('label')
      .filter({ hasText: 'Move to Trash (remove from this vault after transfer)' })
      .locator('input[type="radio"]')
      .check();
    await moveModal
      .locator('label')
      .filter({ hasText: 'Target Folder' })
      .locator('select')
      .selectOption({ label: 'Inbox' });
    await moveModal.getByRole('button', { name: 'Move Items', exact: true }).click();
    await expect(moveModal).toBeHidden({ timeout: 15000 });
    await expect(
      page2
        .getByRole('status')
        .filter({ hasText: 'Moved 1 item(s) to the target vault. Originals are in Trash.' })
        .first(),
    ).toBeVisible({ timeout: 10000 });

    // Moved source item is gone from the source vault and present in Trash.
    await expect
      .poll(
        async () =>
          page2.evaluate(async (id) => {
            const electron = (window as unknown as { electron: PageElectron }).electron;
            const item = await electron.items.getById(id);
            const trash = await electron.trash.get();
            const titles = (trash.data ?? []).map((entry) => entry.title);
            return {
              itemStillExists: item.success && Boolean(item.data),
              inTrash: titles.includes('Move Login E2E'),
            };
          }, moveSeed),
        { timeout: 10000 },
      )
      .toEqual({ itemStillExists: false, inTrash: true });

    // --- Switch to Vault Bravo via the sidebar switcher and verify ---
    await page2.locator('button[aria-label="Switch vault"]').first().click();
    await page2.locator('[role="option"]').filter({ hasText: VAULT_B_NAME }).first().click();
    const switchDialog = page2.getByRole('dialog', { name: 'Switch Vault' });
    await expect(switchDialog).toBeVisible({ timeout: 10000 });
    await switchDialog.getByRole('button', { name: 'Switch Vault', exact: true }).click();

    await waitForLockScreen(page2);
    await fillMasterPassword(page2, MASTER_PASSWORD);
    await waitForMainApp(page2);

    // The sidebar tree in the target vault exposes both folders.
    await expect(
      page2.locator('[role="treeitem"]').filter({ hasText: 'Transferred Items' }).first(),
    ).toBeVisible({ timeout: 15000 });
    await expect(
      page2.locator('[role="treeitem"]').filter({ hasText: 'Inbox' }).first(),
    ).toBeVisible({ timeout: 15000 });

    const targetState = await page2.evaluate(
      async ({ copyTitle, moveTitle }) => {
        const electron = (window as unknown as { electron: PageElectron }).electron;
        const all = await electron.items.getAll();
        const items = all.data ?? [];
        const tree = await electron.folders.getTree();
        const flattened: Array<{ id: string; name: string }> = [];
        const walk = (nodes: FolderNode[]): void => {
          for (const node of nodes) {
            flattened.push({ id: node.id, name: node.name });
            if (node.children) walk(node.children);
          }
        };
        walk(tree.data ?? []);

        const copyItem = items.find((entry) => entry.title === copyTitle);
        const moveItem = items.find((entry) => entry.title === moveTitle);
        const copyDetail = copyItem ? await electron.items.getById(copyItem.id) : null;
        const moveDetail = moveItem ? await electron.items.getById(moveItem.id) : null;
        return {
          titles: items.map((entry) => entry.title),
          printItemsFolder: flattened.find((f) => f.name === 'Transferred Items')?.id ?? null,
          inboxFolderId: flattened.find((f) => f.name === 'Inbox')?.id ?? null,
          copyItem: copyItem
            ? {
                folderId: copyItem.folderId,
                notes: copyDetail?.data?.notes ?? null,
                password: copyDetail?.data?.password ?? null,
              }
            : null,
          moveItem: moveItem
            ? {
                folderId: moveItem.folderId,
                password: moveDetail?.data?.password ?? null,
                useCount: moveDetail?.data?.useCount ?? null,
                lastUsedAt: moveDetail?.data?.lastUsedAt ?? null,
              }
            : null,
        };
      },
      { copyTitle: COPY_ITEM_TITLE, moveTitle: MOVE_ITEM_TITLE },
    );

    expect(targetState.titles).toContain(COPY_ITEM_TITLE);
    expect(targetState.titles).toContain(MOVE_ITEM_TITLE);
    expect(targetState.printItemsFolder).toBeTruthy();
    expect(targetState.inboxFolderId).toBeTruthy();

    expect(targetState.copyItem).not.toBeNull();
    expect(targetState.copyItem!.folderId).toBe(targetState.printItemsFolder);
    expect(targetState.copyItem!.password).toBe(COPY_ITEM_PASSWORD);
    expect(targetState.copyItem!.notes).toContain(COPY_SECRET_VALUE);
    expect(targetState.copyItem!.notes).toContain('data-secret="true"');

    expect(targetState.moveItem).not.toBeNull();
    expect(targetState.moveItem!.folderId).toBe(targetState.inboxFolderId);
    expect(targetState.moveItem!.password).toBe(MOVE_ITEM_PASSWORD);
    expect(targetState.moveItem!.useCount).toBe(0);
    expect(targetState.moveItem!.lastUsedAt).toBeNull();

    await dismissDebugPanelIfOpen(page2);
  });
});
