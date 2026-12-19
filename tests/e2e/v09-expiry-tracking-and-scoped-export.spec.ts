import { test, expect } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  launchApp,
  closeApp,
  waitForLockScreen,
  fillMasterPassword,
  waitForMainApp,
  createFolder,
} from './helpers';
import type { E2EContext } from './helpers';

const VAULT_A_PASSWORD = 'E2Ev09!VaultA#Pass2026';
const VAULT_B_PASSWORD = 'E2Ev09!VaultB#Diff2026';
const EXPORT_PASSPHRASE = 'ScopedV2!Export#Pass2026';
const DAY_MS = 86_400_000;

interface CustomFieldView {
  id?: string;
  label: string;
  fieldType: string;
  value: string;
  sortOrder?: number;
}

interface FolderNode {
  id: string;
  parentId: string | null;
  name: string;
  children?: FolderNode[];
}

interface ItemView {
  id: string;
  title: string;
  folderId: string;
  username?: string;
  customFields?: CustomFieldView[];
}

interface ItemDetailView extends ItemView {
  password?: string | null;
  notes?: string | null;
  url?: string;
}

interface PageElectron {
  auth: {
    lock: () => Promise<{ success: boolean }>;
  };
  folders: {
    create: (
      parentId: string | null,
      name: string,
    ) => Promise<{ success: boolean; data: FolderNode }>;
    getTree: () => Promise<{ success: boolean; data: FolderNode[] }>;
  };
  items: {
    getAll: () => Promise<{ success: boolean; data: ItemView[] }>;
    getById: (id: string) => Promise<{ success: boolean; data: ItemDetailView | null }>;
    create: (
      folderId: string,
      fields: {
        title: string;
        username?: string;
        password?: string | null;
        url?: string;
        notes?: string | null;
        customFields?: CustomFieldView[];
      },
    ) => Promise<{ success: boolean; data: ItemView; error?: string }>;
  };
  vaults: {
    create: (params: {
      name: string;
      masterPassword: string;
    }) => Promise<{ success: boolean; data: { id: string; name: string } }>;
    setDefault: (vaultId: string) => Promise<{ success: boolean }>;
  };
}

/** UTC-midnight-aligned YYYY-MM-DD date relative to today (matches expiry audit). */
function isoDayOffset(days: number): string {
  const base = Math.floor(Date.now() / DAY_MS) * DAY_MS;
  return new Date(base + days * DAY_MS).toISOString().slice(0, 10);
}

async function mockOpenDialog(ctx: E2EContext, filePath: string): Promise<void> {
  await ctx.app.evaluate(({ dialog }, targetPath) => {
    dialog.showOpenDialog = async () => ({
      canceled: false,
      filePaths: [targetPath],
    });
  }, filePath);
}

async function mockSaveDialog(ctx: E2EContext, filePath: string): Promise<void> {
  await ctx.app.evaluate(({ dialog }, targetPath) => {
    dialog.showSaveDialog = async () => ({
      canceled: false,
      filePath: targetPath,
    });
  }, filePath);
}

test.describe('v0.9.0 E2E: Expiry Tracking & Scoped .spm v2 Export', () => {
  let ctx: E2EContext;

  test.beforeEach(async () => {
    ctx = await launchApp();
    await waitForLockScreen(ctx.page);
    await fillMasterPassword(ctx.page, VAULT_A_PASSWORD);
    await waitForMainApp(ctx.page);
  });

  test.afterEach(async () => {
    await closeApp(ctx);
  });

  // =========================================================================
  // Skenario 1: Buat item dari template API Key, isi Expiry Date lewat UI ->
  // cek banner HomeView & section Expiring Credentials di PasswordHealthView
  // + navigasi Go to item.
  // =========================================================================
  test('surfaces expired API Key credential in Home banner and Password Health', async () => {
    await createFolder(ctx.page, 'ExpiryFolder');

    // Create an item from the API Key template.
    await ctx.page.getByRole('button', { name: 'New item from template' }).first().click();
    await ctx.page.getByRole('menuitem', { name: /API \/ Developer Key/ }).click();
    await expect(ctx.page.locator('input[placeholder="Untitled"]')).toBeHidden({
      timeout: 10000,
    });
    await expect(ctx.page.getByRole('heading', { name: 'API Key', level: 2 }).first()).toBeVisible({
      timeout: 10000,
    });

    // Switch to edit mode and fill the template's 5th field (Expiry Date).
    await ctx.page.getByRole('button', { name: 'Edit', exact: true }).click();
    const valueInputs = ctx.page.locator('input[aria-label="Value"]');
    await expect(valueInputs).toHaveCount(5, { timeout: 10000 });
    const expiredOn = isoDayOffset(-7);
    await valueInputs.nth(4).fill(expiredOn);

    // Custom fields autosave is debounced (800ms); poll until persisted.
    await expect
      .poll(
        async () =>
          ctx.page.evaluate(async () => {
            const electron = (window as unknown as { electron: PageElectron }).electron;
            const found = (await electron.items.getAll()).data.find(
              (entry) => entry.title === 'API Key',
            );
            if (!found) return null;
            const detail = (await electron.items.getById(found.id)).data;
            return (
              detail?.customFields?.find((field) => field.label === 'Expiry Date')?.value ?? null
            );
          }),
        { timeout: 10000 },
      )
      .toBe(expiredOn);

    // Return to HomeView via the breadcrumb (also clears the selected item).
    await ctx.page
      .locator('nav[aria-label="Breadcrumb"] button[aria-label="Go to home"]')
      .first()
      .click();
    await expect(ctx.page.getByRole('heading', { name: 'Home', level: 1 }).first()).toBeVisible({
      timeout: 10000,
    });

    // HomeView banner reports the expired credential.
    await expect(
      ctx.page.getByText('1 credential(s) expired, 0 expiring within 30 days'),
    ).toBeVisible({ timeout: 10000 });

    // Navigate to Password Health via the banner action.
    await ctx.page.getByRole('button', { name: 'Review Health' }).click();
    await expect(ctx.page.getByText('Expiring & Expired Credentials').first()).toBeVisible({
      timeout: 10000,
    });
    await expect(ctx.page.getByText('Expiring Credentials').first()).toBeVisible();

    const expirySection = ctx.page
      .locator('.notion-card')
      .filter({ hasText: 'Expiring & Expired Credentials' })
      .last();
    await expect(expirySection.getByText('API Key').first()).toBeVisible();
    await expect(expirySection.getByText('Expiry Date ·', { exact: false }).first()).toBeVisible();
    await expect(expirySection.getByText('Expired 7d ago')).toBeVisible();

    // Navigate to the item via "Go to item".
    await expirySection.getByRole('button', { name: 'Go to item' }).first().click();
    await expect(ctx.page.getByRole('heading', { name: 'API Key', level: 2 }).first()).toBeVisible({
      timeout: 10000,
    });
    await expect(ctx.page.getByText('Expiry Date').first()).toBeVisible();
    await expect(ctx.page.getByText(expiredOn).first()).toBeVisible();
  });

  // =========================================================================
  // Skenario 2: Multi-select 2 item di FolderView -> Export (.spm) di
  // BulkActionBar -> ExportDialog langsung di step passphrase dengan scope
  // badge -> export .spm v2 -> import ke vault baru -> verifikasi isi.
  // =========================================================================
  test('exports selected items from FolderView and imports them into a new vault', async () => {
    await createFolder(ctx.page, 'Scoped Folder');

    const soonOn = isoDayOffset(10);
    const seeded = await ctx.page.evaluate(async (expiryDate) => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      const tree = (await electron.folders.getTree()).data;
      const findFolder = (nodes: FolderNode[]): FolderNode | null => {
        for (const node of nodes) {
          if (node.name === 'Scoped Folder') return node;
          if (node.children) {
            const found = findFolder(node.children);
            if (found) return found;
          }
        }
        return null;
      };
      const folder = findFolder(tree);
      if (!folder) throw new Error('Scoped Folder not found');

      const one = await electron.items.create(folder.id, {
        title: 'Selected One',
        username: 'one@scoped.test',
        password: 'Scoped!Pass#One2026',
        customFields: [
          { label: 'Expiry Date', fieldType: 'date', value: expiryDate, sortOrder: 0 },
        ],
      });
      if (!one.success) throw new Error(`Failed to create Selected One: ${one.error}`);

      const two = await electron.items.create(folder.id, {
        title: 'Selected Two',
        username: 'two@scoped.test',
        password: 'Scoped!Pass#Two2026',
      });
      if (!two.success) throw new Error(`Failed to create Selected Two: ${two.error}`);

      const three = await electron.items.create(folder.id, {
        title: 'Unselected Three',
        username: 'three@scoped.test',
        password: 'Scoped!Pass#Three2026',
      });
      if (!three.success) throw new Error(`Failed to create Unselected Three: ${three.error}`);

      return { folderId: folder.id };
    }, soonOn);
    expect(seeded.folderId).toBeTruthy();

    // Reload FolderView items: go Home via breadcrumb, then reopen the folder.
    await ctx.page
      .locator('nav[aria-label="Breadcrumb"] button[aria-label="Go to home"]')
      .first()
      .click();
    await expect(ctx.page.getByRole('heading', { name: 'Home', level: 1 }).first()).toBeVisible({
      timeout: 10000,
    });
    const folderNode = ctx.page.locator('[role="treeitem"]:has-text("Scoped Folder")').first();
    await folderNode.click();

    const selectOne = ctx.page.getByRole('checkbox', { name: 'Select Selected One' });
    const selectTwo = ctx.page.getByRole('checkbox', { name: 'Select Selected Two' });
    await expect(selectOne).toBeVisible({ timeout: 10000 });
    await selectOne.check();
    await selectTwo.check();
    await expect(ctx.page.getByText('2 items selected')).toBeVisible({ timeout: 5000 });

    // Open the bulk export dialog: locked to .spm v2 passphrase step.
    await ctx.page.getByRole('button', { name: 'Export (.spm)' }).click();
    const exportDialog = ctx.page.getByRole('dialog', { name: /Export data dialog/i });
    await expect(exportDialog).toBeVisible({ timeout: 10000 });
    await expect(exportDialog.getByText('Exporting 2 selected items')).toBeVisible();
    await expect(exportDialog.getByText('Protect Export with a Passphrase')).toBeVisible();

    const exportPath = join(ctx.userDataDir, 'scoped-selected.spm');
    await mockSaveDialog(ctx, exportPath);
    const passwordInputs = exportDialog.locator('input[type="password"]');
    await expect(passwordInputs.nth(0)).toBeVisible({ timeout: 5000 });
    await passwordInputs.nth(0).fill(EXPORT_PASSPHRASE);
    await passwordInputs.nth(1).fill(EXPORT_PASSPHRASE);
    await exportDialog.getByRole('button', { name: 'Export Encrypted Backup' }).click();

    await expect(ctx.page.getByText('Export completed successfully').first()).toBeVisible({
      timeout: 15000,
    });
    await exportDialog.getByRole('button', { name: 'Done' }).click();

    expect(existsSync(exportPath)).toBe(true);
    const exportedJson = JSON.parse(readFileSync(exportPath, 'utf8')) as {
      formatVersion: number;
      kdfAlgorithm: string;
    };
    expect(exportedJson.formatVersion).toBe(2);
    expect(exportedJson.kdfAlgorithm).toBe('argon2id');

    // Create Vault B (different master password & DEK), then relaunch.
    await ctx.page.evaluate(async (vaultBPassword) => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      const createRes = await electron.vaults.create({
        name: 'Vault B',
        masterPassword: vaultBPassword,
      });
      if (!createRes.success) {
        throw new Error('Failed to create Vault B');
      }
      await electron.vaults.setDefault(createRes.data.id);
      await electron.auth.lock();
    }, VAULT_B_PASSWORD);

    const userDataDir = ctx.userDataDir;
    await closeApp(ctx);
    ctx = await launchApp({ userDataDir });
    await waitForLockScreen(ctx.page);
    await fillMasterPassword(ctx.page, VAULT_B_PASSWORD);
    await waitForMainApp(ctx.page);

    const initialBItems = await ctx.page.evaluate(async () => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      return (await electron.items.getAll()).data;
    });
    expect(initialBItems).toHaveLength(0);

    // Import the scoped .spm v2 into Vault B via Settings -> Data.
    await ctx.page.locator('button:has-text("Settings")').first().click();
    await ctx.page.locator('nav button:has-text("Data")').first().click();
    await mockOpenDialog(ctx, exportPath);
    await ctx.page.getByRole('button', { name: 'Import Database' }).click();
    await ctx.page.getByRole('button', { name: /Encrypted JSON \(\.spm\)/ }).click();
    await ctx.page.getByRole('button', { name: 'Browse Files' }).click();

    const importDialog = ctx.page.getByRole('dialog', { name: /Import data dialog/i });
    await expect(importDialog.getByText('Enter Export Passphrase')).toBeVisible({ timeout: 10000 });
    await importDialog.locator('input[type="password"]').first().fill(EXPORT_PASSPHRASE);
    await importDialog.getByRole('button', { name: 'Decrypt & Continue' }).click();
    await expect(ctx.page.getByText(/Successfully imported 2/i).first()).toBeVisible({
      timeout: 15000,
    });
    await importDialog.getByRole('button', { name: 'Done' }).click();

    const verifiedInB = await ctx.page.evaluate(async () => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      const all = (await electron.items.getAll()).data;
      const one = all.find((entry) => entry.title === 'Selected One');
      const detail = one ? (await electron.items.getById(one.id)).data : null;
      const folders = (await electron.folders.getTree()).data.map((entry) => entry.name);
      return {
        titles: all.map((entry) => entry.title).sort(),
        folderNames: folders,
        detail,
      };
    });

    expect(verifiedInB.titles).toEqual(['Selected One', 'Selected Two']);
    expect(verifiedInB.titles).not.toContain('Unselected Three');
    expect(verifiedInB.detail?.username).toBe('one@scoped.test');
    expect(verifiedInB.detail?.password).toBe('Scoped!Pass#One2026');
    expect(
      verifiedInB.detail?.customFields?.find((field) => field.label === 'Expiry Date')?.value,
    ).toBe(soonOn);
    expect(
      verifiedInB.detail?.customFields?.find((field) => field.label === 'Expiry Date')?.fieldType,
    ).toBe('date');
    expect(verifiedInB.folderNames).toContain('Scoped Folder');
  });

  // =========================================================================
  // Skenario 3: Klik kanan folder di Sidebar -> Export Folder (.spm) ->
  // verifikasi dialog & scope badge nama folder.
  // =========================================================================
  test('opens folder-scoped export dialog from the sidebar context menu', async () => {
    await createFolder(ctx.page, 'Folder Export Target');

    const folderNode = ctx.page
      .locator('[role="treeitem"]:has-text("Folder Export Target")')
      .first();
    await folderNode.click({ button: 'right' });
    await ctx.page.getByRole('button', { name: 'Export Folder (.spm)' }).click();

    const exportDialog = ctx.page.getByRole('dialog', { name: /Export data dialog/i });
    await expect(exportDialog).toBeVisible({ timeout: 10000 });
    await expect(exportDialog.getByText("Exporting folder 'Folder Export Target'")).toBeVisible();
    await expect(exportDialog.getByText('Protect Export with a Passphrase')).toBeVisible();

    await exportDialog.getByRole('button', { name: 'Close dialog' }).click();
    await expect(exportDialog).toBeHidden({ timeout: 5000 });
  });
});
