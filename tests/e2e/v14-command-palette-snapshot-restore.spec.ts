/**
 * v14-command-palette-snapshot-restore.spec.ts
 *
 * E2E Playwright suite for SecurePass Manager v0.14.0:
 *  1. Command Palette (Cmd/Ctrl+K): `>` command-only mode navigation, running
 *     commands (Password Generator, New Login template), and inline
 *     Quick-Copy for username / password / TOTP without opening the item.
 *  2. Settings -> Data Auto-Backup: create a snapshot, open the Restore
 *     dialog with integrity verification, restore as a new vault, and
 *     delete a snapshot via the ConfirmDialog (no native confirm()).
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
} from './helpers';
import type { E2EContext } from './helpers';

const MASTER_PASSWORD = 'E2Ev14!Vault#Pass2026';
const ITEM_TITLE = 'Palette Entry';
const ITEM_USERNAME = 'palette@example.com';
const ITEM_PASSWORD = 'P@l3tteSecret#2026';
const ITEM_OTP_SECRET = 'JBSWY3DPEHPK3PXP';

interface PageElectron {
  folders: {
    create: (
      parentId: string | null,
      name: string,
    ) => Promise<{ success: boolean; data?: { id: string }; error?: string }>;
  };
  items: {
    create: (
      folderId: string,
      fields: {
        title: string;
        username?: string;
        password?: string;
        url?: string;
        otpConfig?: { secret: string; period?: number; digits?: number; algorithm?: string };
      },
    ) => Promise<{ success: boolean; data?: { id: string; title: string }; error?: string }>;
    getAll: () => Promise<{
      success: boolean;
      data?: Array<{ id: string; title: string }>;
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

async function openQuickFind(page: Page): Promise<void> {
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k');
  const input = page.locator('input[placeholder="Search folders, items, tags..."]');
  await expect(input).toBeVisible({ timeout: 5000 });
  await input.waitFor({ state: 'visible' });
}

async function closeQuickFindWithEscape(page: Page): Promise<void> {
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Quick Find' })).toBeHidden({ timeout: 5000 });
}

test.describe('v0.14.0 E2E: Command Palette, Quick-Copy & Snapshot Restore', () => {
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

  async function launchAndUnlock(): Promise<E2EContext> {
    const launched = await launchApp();
    ctx = launched;
    await waitForLockScreen(launched.page);
    await fillMasterPassword(launched.page, MASTER_PASSWORD);
    await waitForMainApp(launched.page);
    return launched;
  }

  /** Wait until the debounced Quick Find results show `firstText` as the top result. */
  async function waitForTopResult(page: Page, firstText: string): Promise<void> {
    await expect(
      page
        .getByRole('dialog', { name: 'Quick Find' })
        .locator('[data-result-index="0"]')
        .filter({ hasText: firstText })
        .first(),
    ).toBeVisible({ timeout: 5000 });
  }

  test('runs `>` commands and inline quick-copies username, password, and TOTP', async () => {
    const { page } = await launchAndUnlock();

    // Create the folder through the UI so stores can target it for template items.
    await createFolder(page, 'Palette Folder');

    // Seed an item with username, password, and TOTP config into that folder.
    const seeded = await page.evaluate(
      async ({ title, username, password, otpSecret }) => {
        const electron = (window as unknown as { electron: PageElectron }).electron;
        const tree = await electron.folders.getTree();
        if (!tree.success || !tree.data) {
          throw new Error(`Failed to load folder tree: ${tree.error ?? 'unknown'}`);
        }
        const findFolder = (
          nodes: Array<{ id: string; name: string; children?: unknown[] }>,
        ): { id: string; name: string } | null => {
          for (const node of nodes) {
            if (node.name === 'Palette Folder') return { id: node.id, name: node.name };
            const found = findFolder((node.children ?? []) as typeof nodes);
            if (found) return found;
          }
          return null;
        };
        const folder = findFolder(tree.data);
        if (!folder) {
          throw new Error('Palette Folder not found in tree');
        }
        const item = await electron.items.create(folder.id, {
          title,
          username,
          password,
          url: 'https://palette.example',
          otpConfig: {
            secret: otpSecret,
            period: 30,
            digits: 6,
            algorithm: 'SHA1',
          },
        });
        if (!item.success) {
          throw new Error(`Failed to create item: ${item.error ?? 'unknown'}`);
        }
        return { folderId: folder.id, itemId: item.data?.id };
      },
      {
        title: ITEM_TITLE,
        username: ITEM_USERNAME,
        password: ITEM_PASSWORD,
        otpSecret: ITEM_OTP_SECRET,
      },
    );
    expect(seeded.itemId).toBeTruthy();

    // 1. Command-only mode (`>`): navigate to Settings.
    await openQuickFind(page);
    const quickFindInput = page.locator('input[placeholder="Search folders, items, tags..."]');
    await quickFindInput.fill('> settings');
    await waitForTopResult(page, 'Open Settings');
    await quickFindInput.press('Enter');
    await expect(page.getByRole('dialog', { name: 'Quick Find' })).toBeHidden({ timeout: 5000 });
    await expect(page.locator('nav button:has-text("Data")').first()).toBeVisible({
      timeout: 10000,
    });

    // 2. Command-only mode: open the standalone Password Generator.
    await openQuickFind(page);
    await quickFindInput.fill('> open password generator');
    await waitForTopResult(page, 'Open Password Generator');
    await quickFindInput.press('Enter');
    const generatorDialog = page.getByRole('dialog', { name: 'Password Generator' });
    await expect(generatorDialog).toBeVisible({ timeout: 5000 });
    await page.keyboard.press('Escape');
    await expect(generatorDialog).toBeHidden({ timeout: 5000 });

    // 3. Command-only mode: create a New Login from the template.
    await openQuickFind(page);
    await quickFindInput.fill('> new login');
    await waitForTopResult(page, 'New Login');
    await quickFindInput.press('Enter');
    await expect(page.getByRole('dialog', { name: 'Quick Find' })).toBeHidden({ timeout: 5000 });
    await expect
      .poll(
        async () => {
          return await page.evaluate(async () => {
            const electron = (window as unknown as { electron: PageElectron }).electron;
            const all = await electron.items.getAll();
            return all.data?.some((entry) => entry.title === 'Login') ?? false;
          });
        },
        { timeout: 10000 },
      )
      .toBe(true);

    const quickFindDialog = page.getByRole('dialog', { name: 'Quick Find' });

    // 4. Inline Quick-Copy: Username.
    await openQuickFind(page);
    await quickFindInput.fill(ITEM_TITLE);
    const itemRow = quickFindDialog
      .locator('[data-result-index]')
      .filter({ hasText: ITEM_TITLE })
      .first();
    await expect(itemRow).toBeVisible({ timeout: 5000 });
    const copyUsernameButton = itemRow.getByRole('button', {
      name: 'Copy username',
      exact: true,
    });
    await expect(copyUsernameButton).toBeVisible({ timeout: 5000 });
    await copyUsernameButton.click();
    await expect(
      page.getByRole('status').filter({ hasText: 'Username copied' }).first(),
    ).toBeVisible({
      timeout: 5000,
    });
    await expect(quickFindDialog).toBeHidden({ timeout: 5000 });

    // 5. Inline Quick-Copy: Password.
    await openQuickFind(page);
    await quickFindInput.fill(ITEM_TITLE);
    await expect(itemRow).toBeVisible({ timeout: 5000 });
    const copyPasswordButton = itemRow.getByRole('button', {
      name: 'Copy password',
      exact: true,
    });
    await expect(copyPasswordButton).toBeVisible({ timeout: 5000 });
    await copyPasswordButton.click();
    await expect(
      page.getByRole('status').filter({ hasText: 'Password copied' }).first(),
    ).toBeVisible({
      timeout: 5000,
    });
    await expect(quickFindDialog).toBeHidden({ timeout: 5000 });

    // 6. Inline Quick-Copy: TOTP via the inline button.
    await openQuickFind(page);
    await quickFindInput.fill(ITEM_TITLE);
    await expect(itemRow).toBeVisible({ timeout: 5000 });
    const copyOtpButton = itemRow.getByRole('button', { name: 'Copy 2FA code', exact: true });
    await expect(copyOtpButton).toBeVisible({ timeout: 5000 });
    await copyOtpButton.click();
    await expect(
      page.getByRole('status').filter({ hasText: '2FA code copied' }).first(),
    ).toBeVisible({
      timeout: 5000,
    });
    await expect(quickFindDialog).toBeHidden({ timeout: 5000 });

    // Closing Quick Find with Escape still works after all actions.
    await openQuickFind(page);
    await closeQuickFindWithEscape(page);
    await dismissDebugPanelIfOpen(page);
  });

  test('verifies, restores, and deletes snapshots from Settings Auto-Backup', async () => {
    const { page } = await launchAndUnlock();

    // Open Settings -> Data.
    await page.locator('button:has-text("Settings")').first().click();
    await page.locator('nav button:has-text("Data")').first().click();
    await expect(page.getByText('Auto-Backup').first()).toBeVisible({ timeout: 10000 });

    // Create a manual snapshot.
    await page.getByRole('button', { name: 'Backup Now' }).click();
    const snapshotRow = page.locator('li').filter({ hasText: /backup-\d{8}-\d{6}-manual\.spmv/ });
    await expect(snapshotRow.first()).toBeVisible({ timeout: 15000 });

    // Open the Restore dialog: verification runs automatically.
    await snapshotRow.first().getByRole('button', { name: 'Restore', exact: true }).click();
    const restoreDialog = page.getByRole('dialog', { name: 'Restore Snapshot' });
    await expect(restoreDialog).toBeVisible({ timeout: 10000 });
    await expect(restoreDialog.getByText('Snapshot integrity verified')).toBeVisible({
      timeout: 10000,
    });
    await expect(restoreDialog.getByText('Database checksum')).toBeVisible();
    await expect(restoreDialog.getByText('Attachments')).toBeVisible();

    // Restore as a new vault (default mode).
    const newVaultNameInput = restoreDialog.locator('input[type="text"]');
    await newVaultNameInput.fill('E2E Restored Vault');
    const restoreSubmit = restoreDialog.getByRole('button', { name: 'Restore Snapshot' });
    await expect(restoreSubmit).toBeEnabled();
    await restoreSubmit.click();
    await expect(restoreDialog).toBeHidden({ timeout: 15000 });
    await expect(
      page
        .getByRole('status')
        .filter({ hasText: 'Snapshot restored as E2E Restored Vault.' })
        .first(),
    ).toBeVisible({ timeout: 10000 });

    // Delete the snapshot via the ConfirmDialog (not native confirm()).
    await snapshotRow.first().getByRole('button', { name: 'Delete', exact: true }).click();
    const deleteDialog = page.getByRole('dialog', { name: 'Delete Snapshot' });
    await expect(deleteDialog).toBeVisible({ timeout: 10000 });
    await expect(deleteDialog).toContainText('Delete this snapshot permanently?');
    await deleteDialog.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(deleteDialog).toBeHidden({ timeout: 10000 });

    await expect(page.locator('li').filter({ hasText: /manual\.spmv/ })).toHaveCount(0, {
      timeout: 10000,
    });
    await expect(page.getByText('No snapshots yet.')).toBeVisible({ timeout: 10000 });
    await dismissDebugPanelIfOpen(page);
  });
});
