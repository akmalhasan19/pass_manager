import { test, expect } from '@playwright/test';
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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

const MASTER_PASSWORD = 'E2Ev07!Vault#Master2026';
const TOTP_SECRET = 'JBSWY3DPEHPK3PXP';

interface PageElectron {
  folders: {
    create: (
      parentId: string | null,
      name: string,
    ) => Promise<{ success: boolean; data: { id: string; name: string } }>;
  };
  items: {
    getAll: () => Promise<{
      success: boolean;
      data: Array<{
        id: string;
        title: string;
        username: string;
        folderId: string;
        isFavorite: boolean;
      }>;
    }>;
    create: (
      folderId: string,
      fields: {
        title: string;
        username?: string;
        password?: string | null;
        url?: string;
        otpConfig?: {
          secret: string;
          period: number;
          digits: number;
          algorithm: 'SHA1' | 'SHA256' | 'SHA512';
        } | null;
      },
    ) => Promise<{ success: boolean; data: { id: string; title: string } }>;
    toggleFavorite: (id: string) => Promise<{ success: boolean }>;
    bulkToggleFavorite: (itemIds: string[], isFavorite: boolean) => Promise<{ success: boolean }>;
    delete: (id: string) => Promise<{ success: boolean }>;
  };
  tags: {
    create: (name: string, color?: string) => Promise<{ id: string; name: string; color: string }>;
    attach: (itemId: string, tagId: string) => Promise<void>;
    getAllWithCounts: () => Promise<
      Array<{ id: string; name: string; color: string; itemCount: number }>
    >;
  };
  vaults: {
    getActive: () => Promise<{
      success: boolean;
      data: {
        vaultId: string;
        vault: { id: string; name: string; databasePath: string; storageMode?: string };
      };
    }>;
    convertToPortable: (params: {
      vaultId: string;
      targetDirectory: string;
      removeOldManagedFiles?: boolean;
    }) => Promise<{
      success: boolean;
      data?: { vault: { id: string; databasePath: string; storageMode: string } };
      error?: string;
    }>;
    reloadFromDisk: () => Promise<{ success: boolean; error?: string }>;
  };
}

test.describe('v0.7.0 E2E: Trash, Tag & Filter, Authenticator Hub & Portable Smart Merge', () => {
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

  // =========================================================================
  // 5.1.1: Trash flow — delete item -> open Trash -> verify title -> Restore
  // =========================================================================
  test('deletes an item, shows its decrypted title in Trash, and restores it', async () => {
    await createFolder(ctx.page, 'TrashTestFolder');

    const createdId = await ctx.page.evaluate(async () => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      const folderRes = await electron.folders.create(null, 'TrashItems');
      const itemRes = await electron.items.create(folderRes.data.id, {
        title: 'Deleted Secret Account',
        username: 'deleted.user@example.com',
        password: 'Str0ng!TrashPassword#2026',
      });
      await electron.items.delete(itemRes.data.id);
      return itemRes.data.id;
    });
    expect(createdId).toBeTruthy();

    // Open Trash from Sidebar
    await ctx.page.locator('aside button:has-text("Trash")').first().click();

    // Verify decrypted title and subtitle (username) are visible in TrashView
    await expect(ctx.page.getByText('Deleted Secret Account', { exact: true })).toBeVisible({
      timeout: 5000,
    });
    await expect(ctx.page.getByText('deleted.user@example.com', { exact: true })).toBeVisible({
      timeout: 5000,
    });

    // Click Restore
    await ctx.page.getByRole('button', { name: 'Restore', exact: true }).first().click();

    // Trash should now show empty state
    await expect(ctx.page.getByText('Trash is empty', { exact: true })).toBeVisible({
      timeout: 5000,
    });

    // Verify the item is back in the vault
    const allItems = await ctx.page.evaluate(async () => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      return (await electron.items.getAll()).data;
    });
    expect(allItems.some((item) => item.title === 'Deleted Secret Account')).toBe(true);
  });

  // =========================================================================
  // 5.1.2: Tag & Filter flow — rename/recolor tag in Sidebar + folder filters
  // =========================================================================
  test('renames and recolors a tag from Sidebar and filters items inside a folder', async () => {
    await createFolder(ctx.page, 'FilterWorkspace');

    await ctx.page.evaluate(async (secret) => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      const foldersRes = await (
        window as unknown as {
          electron: {
            folders: {
              getTree: () => Promise<{
                success: boolean;
                data: Array<{ id: string; name: string }>;
              }>;
            };
          };
        }
      ).electron.folders.getTree();
      const folder = foldersRes.data.find((f) => f.name === 'FilterWorkspace');
      if (!folder) throw new Error('FilterWorkspace folder not found');

      const itemWith2faFav = (
        await electron.items.create(folder.id, {
          title: 'GitHub Enterprise',
          username: 'dev@corp.example',
          password: 'Gh!Enterprise#Pass2026',
          url: 'https://github.com',
          otpConfig: { secret, period: 30, digits: 6, algorithm: 'SHA1' },
        })
      ).data;
      await electron.items.toggleFavorite(itemWith2faFav.id);

      await electron.items.create(folder.id, {
        title: 'Plain Login',
        username: 'basic@example.com',
        password: 'Basic!Password#2026',
        url: 'https://plain.example.com',
      });

      const tag = await electron.tags.create('WorkOld', '#6366f1');
      await electron.tags.attach(itemWith2faFav.id, tag.id);
    }, TOTP_SECRET);

    // Reload folder items in UI so Sidebar refreshes tags badge/list
    await ctx.page.locator('aside button:has-text("Favorites")').first().click();

    // Open tag actions menu for "WorkOld" in Sidebar
    const tagRow = ctx.page.locator('aside').getByText('WorkOld', { exact: true }).first();
    await expect(tagRow).toBeVisible({ timeout: 5000 });
    await ctx.page.locator('aside button[aria-label="Tag actions"]').first().click();

    await ctx.page.getByText('Rename & Color', { exact: true }).click();

    const nameInput = ctx.page.getByPlaceholder('Tag name').first();
    await expect(nameInput).toBeVisible({ timeout: 5000 });
    await nameInput.fill('WorkRenamed');
    await ctx.page.getByRole('button', { name: 'Color #22c55e', exact: true }).click();
    await ctx.page.getByRole('button', { name: 'Save', exact: true }).click();

    // Verify renamed tag appears in Sidebar and persists with new color
    await expect(ctx.page.locator('aside').getByText('WorkRenamed', { exact: true })).toBeVisible({
      timeout: 5000,
    });
    const tagsAfter = await ctx.page.evaluate(async () => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      return await electron.tags.getAllWithCounts();
    });
    expect(tagsAfter.some((t) => t.name === 'WorkRenamed' && t.color === '#22c55e')).toBe(true);

    // Open FilterWorkspace folder and test Filter popover
    await openFolder(ctx.page, 'FilterWorkspace');
    await expect(ctx.page.getByText('GitHub Enterprise').first()).toBeVisible({ timeout: 5000 });
    await expect(ctx.page.getByText('Plain Login').first()).toBeVisible({ timeout: 5000 });

    // Open Filter popover
    await ctx.page.locator('button[aria-label="Filter"]').first().click();
    await expect(ctx.page.getByText('Filters', { exact: true })).toBeVisible({ timeout: 5000 });

    // Toggle "Has 2FA" chip -> only GitHub Enterprise remains visible
    await ctx.page.getByRole('button', { name: 'Has 2FA', exact: true }).click();
    await expect(ctx.page.getByText('GitHub Enterprise').first()).toBeVisible();
    await expect(ctx.page.getByText('Plain Login')).toHaveCount(0);

    // Toggle "Favorites" chip as well -> GitHub Enterprise still matches
    await ctx.page.getByRole('button', { name: 'Favorites', exact: true }).click();
    await expect(ctx.page.getByText('GitHub Enterprise').first()).toBeVisible();

    // Clear filters -> both items visible again
    await ctx.page.getByRole('button', { name: 'Clear Filters', exact: true }).click();
    await expect(ctx.page.getByText('Plain Login').first()).toBeVisible({ timeout: 5000 });

    // Local text search filter
    const filterSearch = ctx.page.getByPlaceholder('Search title, username, or URL').first();
    await filterSearch.fill('plain.example.com');
    await expect(ctx.page.getByText('Plain Login').first()).toBeVisible();
    await expect(ctx.page.getByText('GitHub Enterprise')).toHaveCount(0);
  });

  // =========================================================================
  // 5.1.3: Authenticator Hub — live TOTP code -> Copy -> ClipboardStatusPill -> Open Item
  // =========================================================================
  test('displays live TOTP codes in Authenticator Hub, copies via secure clipboard, and opens item', async () => {
    const itemId = await ctx.page.evaluate(async (secret) => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      const folder = (await electron.folders.create(null, '2FA Accounts')).data;
      const created = (
        await electron.items.create(folder.id, {
          title: 'AWS Root Console',
          username: 'root@aws.example.com',
          password: 'Aws!Root#Password2026',
          otpConfig: { secret, period: 30, digits: 6, algorithm: 'SHA1' },
        })
      ).data;
      return created.id;
    }, TOTP_SECRET);

    // Open Authenticator from Sidebar
    await ctx.page.locator('aside button:has-text("Authenticator")').first().click();

    const card = ctx.page.getByTestId(`authenticator-card-${itemId}`);
    await expect(card).toBeVisible({ timeout: 5000 });
    await expect(card.getByText('AWS Root Console')).toBeVisible();

    // Verify a live 6-digit formatted code (e.g. "123 456") is rendered
    await expect(card.locator('button', { hasText: /^\d{3}\s\d{3}$/ }).first()).toBeVisible({
      timeout: 5000,
    });

    // Click Copy and verify ClipboardStatusPill appears
    await card.getByRole('button', { name: 'Copy code for AWS Root Console' }).click();
    await expect(card.getByText('Copied!')).toBeVisible({ timeout: 5000 });
    await expect(ctx.page.getByRole('button', { name: 'Clear now' })).toBeVisible({
      timeout: 5000,
    });

    // Click Open Item -> transitions to ItemDetailView for AWS Root Console
    await card.getByRole('button', { name: 'Open Item', exact: true }).click();
    await expect(ctx.page.getByText('root@aws.example.com').first()).toBeVisible({ timeout: 5000 });
  });

  // =========================================================================
  // 5.1.4: Smart Merge on Portable Vault — simulate conflict -> merge both sides
  // =========================================================================
  test('merges non-conflicting portable vault changes via Smart Merge in VaultConflictDialog', async () => {
    const portableDir = join(ctx.userDataDir, 'portable-sync-e2e');
    mkdirSync(portableDir, { recursive: true });

    // Convert the active vault to portable and create a shared base folder/item
    const { dbPath, folderId } = await ctx.page.evaluate(async (targetDirectory) => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      const active = (await electron.vaults.getActive()).data;
      const converted = await electron.vaults.convertToPortable({
        vaultId: active.vaultId,
        targetDirectory,
        removeOldManagedFiles: false,
      });
      if (!converted.success || !converted.data) {
        throw new Error(converted.error || 'convertToPortable failed');
      }
      const folder = (await electron.folders.create(null, 'SyncedFolder')).data;
      const baseItem = (
        await electron.items.create(folder.id, {
          title: 'Base Shared Item',
          username: 'base@example.com',
          password: 'Base!Password#2026',
        })
      ).data;
      // Flush in-memory SQLite state to the portable SPDB file on disk
      await electron.items.bulkToggleFavorite([baseItem.id], false);
      return {
        dbPath: converted.data.vault.databasePath,
        folderId: folder.id,
      };
    }, portableDir);

    expect(existsSync(dbPath)).toBe(true);
    const t0Bytes = readFileSync(dbPath);

    // Create "Device B Item" and flush to disk to capture a valid encrypted SPDB snapshot with it
    await ctx.page.evaluate(async (fId) => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      const deviceBItem = (
        await electron.items.create(fId, {
          title: 'Device B Cloud Item',
          username: 'deviceb@example.com',
          password: 'DeviceB!Password#2026',
        })
      ).data;
      await electron.items.bulkToggleFavorite([deviceBItem.id], false);
    }, folderId);
    const deviceBBytes = readFileSync(dbPath);

    // Roll disk back to T0 and reload into memory so this device starts from T0
    writeFileSync(dbPath, t0Bytes);
    const reloadRes = await ctx.page.evaluate(async () => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      return await electron.vaults.reloadFromDisk();
    });
    expect(reloadRes.success).toBe(true);

    // Simulate external sync client writing Device B's SPDB to disk
    writeFileSync(dbPath, deviceBBytes);
    const future = new Date(Date.now() + 5000);
    utimesSync(dbPath, future, future);

    // Now create "Device A Local Item" and flush -> triggers conflict detection & VaultConflictDialog
    await ctx.page.evaluate(async (fId) => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      const deviceAItem = (
        await electron.items.create(fId, {
          title: 'Device A Local Item',
          username: 'devicea@example.com',
          password: 'DeviceA!Password#2026',
        })
      ).data;
      try {
        await electron.items.bulkToggleFavorite([deviceAItem.id], false);
      } catch {
        // Expected DatabaseConflictError while conflict dialog is pushed to renderer
      }
    }, folderId);

    // VaultConflictDialog appears -> choose Smart Merge
    const smartMergeBtn = ctx.page.getByRole('button', {
      name: 'Smart Merge (Combine Changes)',
      exact: true,
    });
    await expect(smartMergeBtn).toBeVisible({ timeout: 10000 });
    await smartMergeBtn.click();

    // SyncMergeConflictModal opens showing clean auto-merge -> click Merge & Save
    await expect(
      ctx.page.getByText('No conflicting items — all changes can be merged automatically.'),
    ).toBeVisible({ timeout: 10000 });
    await ctx.page.getByRole('button', { name: 'Merge & Save', exact: true }).click();

    // Wait for modal to close
    await expect(smartMergeBtn).toBeHidden({ timeout: 10000 });

    // Verify all three items (Base + Device A + Device B) exist in the merged vault
    const mergedTitles = await ctx.page.evaluate(async () => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      const all = await electron.items.getAll();
      return all.data.map((i) => i.title);
    });
    expect(mergedTitles).toContain('Base Shared Item');
    expect(mergedTitles).toContain('Device A Local Item');
    expect(mergedTitles).toContain('Device B Cloud Item');
  });
});
