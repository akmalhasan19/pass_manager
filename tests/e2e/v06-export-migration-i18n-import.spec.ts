import { test, expect } from '@playwright/test';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  launchApp,
  closeApp,
  waitForLockScreen,
  fillMasterPassword,
  waitForMainApp,
} from './helpers';
import type { E2EContext } from './helpers';

const VAULT_A_PASSWORD = 'E2Ev06!VaultA#Pass2026';
const VAULT_B_PASSWORD = 'E2Ev06!VaultB#Diff2026';
const EXPORT_PASSPHRASE = 'PortableV2!Export#Pass2026';
const TOTP_SECRET = 'JBSWY3DPEHPK3PXP';

interface PageElectron {
  auth: {
    lock: () => Promise<{ success: boolean }>;
  };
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
        url: string;
        folderId: string;
        createdAt: number;
        passwordUpdatedAt: number | null;
      }>;
    }>;
    getById: (id: string) => Promise<{
      success: boolean;
      data: {
        id: string;
        title: string;
        username: string;
        password: string | null;
        notes: string | null;
        url: string;
      } | null;
    }>;
    create: (
      folderId: string,
      fields: {
        title: string;
        username?: string;
        password?: string | null;
        url?: string;
        notes?: string | null;
        otpConfig?: {
          secret: string;
          period: number;
          digits: number;
          algorithm: 'SHA1' | 'SHA256' | 'SHA512';
        } | null;
      },
    ) => Promise<{ success: boolean; data: { id: string; title: string } }>;
  };
  otp: {
    getConfig: (itemId: string) => Promise<{
      success: boolean;
      data: { secret: string; period: number; digits: number; algorithm: string } | null;
    }>;
    generate: (itemId: string) => Promise<{
      success: boolean;
      data?: { code: string; remaining: number };
      error?: string;
    }>;
  };
  vaults: {
    create: (params: {
      name: string;
      masterPassword: string;
    }) => Promise<{ success: boolean; data: { id: string; name: string } }>;
    setDefault: (vaultId: string) => Promise<{ success: boolean }>;
  };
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

test.describe('v0.6.0 E2E: i18n switcher, Browser CSV import & .spm v2 cross-vault round-trip', () => {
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
  // 5.1.1: Language switch EN <-> ID in Settings & persistence after restart
  // =========================================================================
  test('switches language EN <-> ID in Settings and persists across app restart', async () => {
    // Open Settings -> General
    await ctx.page.locator('button:has-text("Settings")').first().click();
    await expect(ctx.page.locator('h2:has-text("General")').first()).toBeVisible({
      timeout: 5000,
    });

    // Switch to Bahasa Indonesia
    await ctx.page.getByRole('button', { name: 'Bahasa Indonesia', exact: true }).click();
    await expect(ctx.page.locator('h2:has-text("Umum")').first()).toBeVisible({ timeout: 5000 });
    await expect(ctx.page.getByText('Bahasa', { exact: true }).first()).toBeVisible({
      timeout: 5000,
    });

    // Close and relaunch with the same userDataDir to verify persistence on cold start
    const userDataDir = ctx.userDataDir;
    await closeApp(ctx);
    ctx = await launchApp({ userDataDir });

    await waitForLockScreen(ctx.page);
    const unlockIdButton = ctx.page.getByRole('button', { name: 'Buka Kunci' });
    await expect(unlockIdButton).toBeVisible({ timeout: 5000 });

    // Unlock in Indonesian and verify Main App + Settings remain in Indonesian
    await ctx.page.locator('#master-password').fill(VAULT_A_PASSWORD);
    await unlockIdButton.click();
    await waitForMainApp(ctx.page);

    await expect(ctx.page.getByText('Pencarian Cepat').first()).toBeVisible({ timeout: 5000 });
    await ctx.page.locator('button:has-text("Settings")').first().click();
    await expect(ctx.page.locator('h2:has-text("Umum")').first()).toBeVisible({ timeout: 5000 });

    // Switch back to English and verify immediate UI update
    await ctx.page.getByRole('button', { name: 'English', exact: true }).click();
    await expect(ctx.page.locator('h2:has-text("General")').first()).toBeVisible({
      timeout: 5000,
    });
  });

  // =========================================================================
  // 5.1.2: Import sample Chrome & Firefox CSV via ImportDialog
  // =========================================================================
  test('imports Chrome and Firefox CSV samples via ImportDialog', async () => {
    const chromeCsvPath = join(ctx.userDataDir, 'chrome-passwords.csv');
    writeFileSync(
      chromeCsvPath,
      [
        'name,url,username,password,note',
        'GitHub Personal,https://github.com/login,octocat,Gh!Pass2026,Primary dev account',
        ',android://hash123@com.tokopedia.tkpd/,shopper@example.com,Toko!Pass2026,Mobile app login',
      ].join('\n'),
      'utf8',
    );

    const firefoxCsvPath = join(ctx.userDataDir, 'firefox-passwords.csv');
    writeFileSync(
      firefoxCsvPath,
      [
        'url,username,password,httpRealm,formActionOrigin,guid,timeCreated,timeLastUsed,timePasswordChanged',
        'https://accounts.firefox-example.org/signin,ffuser@example.com,Ff!Pass2026,,https://accounts.firefox-example.org,{guid-1},1700000000000,1705000000000,1710000000000',
        'chrome://FirefoxAccounts,internal,ignored,,chrome://FirefoxAccounts,{guid-2},1700000000000,1700000000000,1700000000000',
      ].join('\n'),
      'utf8',
    );

    // Navigate to Settings -> Data
    await ctx.page.locator('button:has-text("Settings")').first().click();
    await ctx.page.locator('nav button:has-text("Data")').first().click();
    await expect(ctx.page.locator('h2:has-text("Data Management")').first()).toBeVisible({
      timeout: 5000,
    });

    // 1. Import Chrome CSV
    await mockOpenDialog(ctx, chromeCsvPath);
    await ctx.page.getByRole('button', { name: 'Import Database' }).click();
    await ctx.page.getByRole('button', { name: /Chrome \/ Edge \/ Brave CSV/ }).click();
    await ctx.page.getByRole('button', { name: 'Browse Files' }).click();
    await expect(ctx.page.getByText(/Successfully imported 2 items/i).first()).toBeVisible({
      timeout: 10000,
    });
    await ctx.page.getByRole('button', { name: 'Done' }).click();

    // 2. Import Firefox CSV (no title column; skips chrome://FirefoxAccounts)
    await mockOpenDialog(ctx, firefoxCsvPath);
    await ctx.page.getByRole('button', { name: 'Import Database' }).click();
    await ctx.page.getByRole('button', { name: /Firefox CSV/ }).click();
    await ctx.page.getByRole('button', { name: 'Browse Files' }).click();
    await expect(ctx.page.getByText(/Successfully imported 1/i).first()).toBeVisible({
      timeout: 10000,
    });
    await ctx.page.getByRole('button', { name: 'Done' }).click();

    // Verify imported items via IPC
    const allItems = await ctx.page.evaluate(async () => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      const res = await electron.items.getAll();
      return res.data;
    });

    const githubItem = allItems.find((i) => i.title === 'GitHub Personal');
    expect(githubItem).toBeDefined();
    expect(githubItem?.username).toBe('octocat');

    const androidItem = allItems.find((i) => i.username === 'shopper@example.com');
    expect(androidItem).toBeDefined();
    expect(androidItem?.title.toLowerCase()).toContain('tokopedia');

    const firefoxItem = allItems.find((i) => i.username === 'ffuser@example.com');
    expect(firefoxItem).toBeDefined();
    expect(firefoxItem?.title.toLowerCase()).toContain('accounts.firefox-example.org');

    const internalFf = allItems.find((i) => i.username === 'internal');
    expect(internalFf).toBeUndefined();
  });

  // =========================================================================
  // 5.1.3: Export .spm v2 with passphrase from Vault A -> Vault B -> verify item & TOTP
  // =========================================================================
  test('exports passphrase-protected .spm v2 from Vault A and imports item + TOTP into Vault B', async () => {
    const exportPath = join(ctx.userDataDir, 'vault-a-portable.spm');

    // Seed Vault A with a folder and an item containing credentials + TOTP
    const createdInA = await ctx.page.evaluate(async (totpSecret) => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      const folderRes = await electron.folders.create(null, 'Portable Export Folder');
      if (!folderRes.success) {
        throw new Error('Failed to create folder in Vault A');
      }
      const itemRes = await electron.items.create(folderRes.data.id, {
        title: 'VaultA Cloud Account',
        username: 'alice@vaulta.test',
        password: 'VaultA!SuperSecret#99',
        url: 'https://cloud.vaulta.test/login',
        notes: 'Cross-vault portable note',
        otpConfig: {
          secret: totpSecret,
          period: 30,
          digits: 6,
          algorithm: 'SHA1',
        },
      });
      if (!itemRes.success) {
        throw new Error('Failed to create item in Vault A');
      }
      const otpGen = await electron.otp.generate(itemRes.data.id);
      return { itemId: itemRes.data.id, otpCode: otpGen.data?.code ?? null };
    }, TOTP_SECRET);

    expect(createdInA.otpCode).toMatch(/^\d{6}$/);

    // Navigate to Settings -> Data and export .spm v2 with passphrase
    await ctx.page.locator('button:has-text("Settings")').first().click();
    await ctx.page.locator('nav button:has-text("Data")').first().click();

    await mockSaveDialog(ctx, exportPath);
    await ctx.page.getByRole('button', { name: 'Export Database' }).click();
    await ctx.page.getByRole('button', { name: /Encrypted JSON \(\.spm\)/ }).click();

    // Fill Export Passphrase + Confirm Passphrase
    const exportDialog = ctx.page.getByRole('dialog', { name: /Export data dialog/i });
    const passwordInputs = exportDialog.locator('input[type="password"]');
    await expect(passwordInputs.nth(0)).toBeVisible({ timeout: 5000 });
    await passwordInputs.nth(0).fill(EXPORT_PASSPHRASE);
    await passwordInputs.nth(1).fill(EXPORT_PASSPHRASE);
    await exportDialog.getByRole('button', { name: 'Export Encrypted Backup' }).click();

    await expect(ctx.page.getByText('Export completed successfully').first()).toBeVisible({
      timeout: 15000,
    });
    await exportDialog.getByRole('button', { name: 'Done' }).click();

    // Verify exported file exists and is .spm v2
    expect(existsSync(exportPath)).toBe(true);
    const exportedJson = JSON.parse(readFileSync(exportPath, 'utf8')) as {
      formatVersion: number;
      kdfAlgorithm: string;
    };
    expect(exportedJson.formatVersion).toBe(2);
    expect(exportedJson.kdfAlgorithm).toBe('argon2id');

    // Create Vault B (different Master Password & DEK), set as default, and lock to switch cleanly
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

    // Relaunch so Lock Screen selects the new default Vault B cleanly
    const userDataDir = ctx.userDataDir;
    await closeApp(ctx);
    ctx = await launchApp({ userDataDir });

    await waitForLockScreen(ctx.page);
    await fillMasterPassword(ctx.page, VAULT_B_PASSWORD);
    await waitForMainApp(ctx.page);

    // Confirm Vault B starts empty
    const initialBItems = await ctx.page.evaluate(async () => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      return (await electron.items.getAll()).data;
    });
    expect(initialBItems).toHaveLength(0);

    // Import .spm v2 into Vault B via ImportDialog
    await ctx.page.locator('button:has-text("Settings")').first().click();
    await ctx.page.locator('nav button:has-text("Data")').first().click();

    await mockOpenDialog(ctx, exportPath);
    await ctx.page.getByRole('button', { name: 'Import Database' }).click();
    await ctx.page.getByRole('button', { name: /Encrypted JSON \(\.spm\)/ }).click();
    await ctx.page.getByRole('button', { name: 'Browse Files' }).click();

    // Enter Export Passphrase prompt should appear for .spm v2
    const importDialog = ctx.page.getByRole('dialog', { name: /Import data dialog/i });
    await expect(importDialog.getByText('Enter Export Passphrase')).toBeVisible({ timeout: 10000 });
    await importDialog.locator('input[type="password"]').first().fill(EXPORT_PASSPHRASE);
    await importDialog.getByRole('button', { name: 'Decrypt & Continue' }).click();

    await expect(ctx.page.getByText(/Successfully imported 1/i).first()).toBeVisible({
      timeout: 15000,
    });
    await importDialog.getByRole('button', { name: 'Done' }).click();

    // Verify item credentials & TOTP in Vault B
    const verifiedInB = await ctx.page.evaluate(async () => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      const list = (await electron.items.getAll()).data;
      const item = list.find((entry) => entry.title === 'VaultA Cloud Account');
      if (!item) return null;
      const decrypted = (await electron.items.getById(item.id)).data;
      const otpConfig = (await electron.otp.getConfig(item.id)).data;
      const otpGen = await electron.otp.generate(item.id);
      return {
        decrypted,
        otpConfig,
        otpCode: otpGen.data?.code ?? null,
      };
    });

    expect(verifiedInB).not.toBeNull();
    expect(verifiedInB?.decrypted?.username).toBe('alice@vaulta.test');
    expect(verifiedInB?.decrypted?.password).toBe('VaultA!SuperSecret#99');
    expect(verifiedInB?.decrypted?.notes).toBe('Cross-vault portable note');
    expect(verifiedInB?.otpConfig?.secret).toBe(TOTP_SECRET);
    expect(verifiedInB?.otpConfig?.digits).toBe(6);
    expect(verifiedInB?.otpConfig?.period).toBe(30);
    expect(verifiedInB?.otpCode).toMatch(/^\d{6}$/);
  });
});
