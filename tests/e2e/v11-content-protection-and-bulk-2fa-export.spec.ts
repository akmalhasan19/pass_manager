/**
 * v11-content-protection-and-bulk-2fa-export.spec.ts
 *
 * E2E Playwright suite for SecurePass Manager v0.11.0 (Fase 4):
 *  1. Content protection toggle — Settings -> Security -> "Block Screen
 *     Capture & Screenshots" is ON by default, can be turned off, and the
 *     choice persists across an app restart (same userData dir).
 *  2. Bulk 2FA export — create 2 items with TOTP secrets, open the
 *     Authenticator Hub -> Export 2FA, prove a wrong Master Password is
 *     rejected with an error, the correct password yields blur-by-default
 *     QR batches, "Reveal QR code" unblurs, and closing the modal leaves
 *     no secret / URI / QR artifacts in the DOM.
 *
 * Every launch uses the isolated launcher in helpers.ts (fresh userData
 * unless a test explicitly reuses `ctx.userDataDir` to prove persistence),
 * so no real vault data is ever touched.
 */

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
} from './helpers';
import type { E2EContext } from './helpers';

const MASTER_PASSWORD = 'E2Ev11!Vault#Pass2026';
const WRONG_PASSWORD = 'E2Ev11!Wrong#Pass0000';

/** Base32 secrets (synthetic, RFC 6238 style vectors) for the two TOTP items. */
const TOTP_SECRET_A = 'JBSWY3DPEHPK3PXP';
const TOTP_SECRET_B = 'GEZDGNBVGY3TQOJQ';

/** Minimal shape of the preload bridge used by this spec. */
interface PageElectron {
  app: {
    getLifecyclePrefs: () => Promise<{
      success: boolean;
      data: { contentProtection?: boolean } | null;
    }>;
  };
  items: {
    getAll: () => Promise<{
      success: boolean;
      data: Array<{ id: string; title: string }>;
    }>;
  };
  otp: {
    getConfig: (itemId: string) => Promise<{
      success: boolean;
      data: { secret: string; period: number } | null;
    }>;
  };
}

const CONTENT_PROTECTION_LABEL = 'Block Screen Capture & Screenshots';

/**
 * The content-protection row in Settings -> Security. The `<label>` wraps the
 * checkbox and the label text, so resolve the checkbox through it instead of
 * relying on a generic position in the section.
 */
function contentProtectionCheckbox(page: import('playwright').Page) {
  return page
    .locator('label')
    .filter({ hasText: CONTENT_PROTECTION_LABEL })
    .locator('input[type="checkbox"]')
    .first();
}

/** Open Settings -> Security (from the sidebar "Settings" entry). */
async function openSettingsSecurity(page: import('playwright').Page): Promise<void> {
  await page.locator('button:has-text("Settings")').first().click();
  // Settings opens on the General section; switch to Security via the
  // settings sidebar nav, then the Security heading replaces General.
  await page.locator('nav button:has-text("Security")').first().click();
  await expect(page.getByRole('heading', { name: 'Security' }).first()).toBeVisible({
    timeout: 10000,
  });
  await expect(contentProtectionCheckbox(page)).toBeVisible({ timeout: 10000 });
}

/** Create one item with a saved TOTP secret (debounced autosave polled via IPC). */
async function createItemWithOtp(
  page: import('playwright').Page,
  title: string,
  secret: string,
): Promise<void> {
  await createItem(page, title);

  const otpInput = page.locator('#otp-secret');
  await otpInput.scrollIntoViewIfNeeded();
  await otpInput.fill(secret);

  // The OTP autosave is debounced (800ms); poll the IPC config until the
  // secret has been persisted before moving on to the next item.
  await expect
    .poll(
      async () =>
        page.evaluate(async (wantedTitle) => {
          const electron = (window as unknown as { electron: PageElectron }).electron;
          const all = (await electron.items.getAll()).data;
          const found = all.find((entry) => entry.title === wantedTitle);
          if (!found) return null;
          const config = (await electron.otp.getConfig(found.id)).data;
          return config?.secret ?? null;
        }, title),
      { timeout: 10000 },
    )
    .toBe(secret);

  // Close the detail panel by re-clicking the item row (same idiom as the
  // totp-integration spec) so the next New Item starts from the list.
  await page.locator('button[draggable="true"]').filter({ hasText: title }).first().click();
  await expect(
    page.locator('h2').filter({ hasText: 'Select an item to view details' }).first(),
  ).toBeVisible({ timeout: 5000 });
}

test.describe('v0.11.0 E2E: Content Protection & Bulk 2FA Export', () => {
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
  // Scenario 1: content-protection toggle defaults ON, the off choice
  // persists to app-preferences.json, and a restart (same userDataDir)
  // restores the persisted OFF state via Settings -> Security.
  // =========================================================================
  test('Block Screen Capture toggle defaults on and persists across restart', async () => {
    const userDataDir = ctx.userDataDir;

    await openSettingsSecurity(ctx.page);

    const toggle = contentProtectionCheckbox(ctx.page);
    // Default ON — matches DEFAULT_LIFECYCLE_PREFERENCES.contentProtection.
    await expect(toggle).toBeChecked({ timeout: 5000 });

    // Turn it off; the main process persists and echoes the new prefs back.
    await toggle.uncheck();
    await expect(toggle).not.toBeChecked({ timeout: 5000 });

    // Belt-and-braces: the persisted lifecycle prefs really say `false`
    // before we pay for a restart.
    await expect
      .poll(
        async () =>
          ctx.page.evaluate(async () => {
            const electron = (window as unknown as { electron: PageElectron }).electron;
            const prefs = (await electron.app.getLifecyclePrefs()).data;
            return prefs?.contentProtection ?? null;
          }),
        { timeout: 10000 },
      )
      .toBe(false);

    // Restart the app against the SAME userData directory: the vault unlocks
    // straight away (already set up) and Settings must show the persisted
    // OFF state instead of falling back to the ON default.
    await closeApp(ctx);
    ctx = await launchApp({ userDataDir });
    await waitForLockScreen(ctx.page);
    await fillMasterPassword(ctx.page, MASTER_PASSWORD);
    await waitForMainApp(ctx.page);

    await openSettingsSecurity(ctx.page);
    await expect(contentProtectionCheckbox(ctx.page)).not.toBeChecked({ timeout: 10000 });
  });

  // =========================================================================
  // Scenario 2: bulk 2FA export — wrong password rejected, correct password
  // yields blurred QR batches, reveal unblurs, and closing the modal wipes
  // every secret-bearing artifact from the DOM.
  // =========================================================================
  test('exports 2FA QR batches after re-auth and wipes state on close', async () => {
    await createFolder(ctx.page, 'v11 Export Folder');
    await openFolder(ctx.page, 'v11 Export Folder');
    await createItemWithOtp(ctx.page, 'Export Alpha', TOTP_SECRET_A);
    await createItemWithOtp(ctx.page, 'Export Bravo', TOTP_SECRET_B);

    // Open the Authenticator Hub and the bulk-export modal.
    await ctx.page.getByRole('button', { name: 'Authenticator', exact: true }).click();
    await expect(ctx.page.getByRole('heading', { name: 'Authenticator' }).first()).toBeVisible({
      timeout: 10000,
    });

    const exportButton = ctx.page.getByRole('button', { name: 'Export 2FA' });
    await expect(exportButton).toBeEnabled({ timeout: 10000 });
    await exportButton.click();

    const dialog = ctx.page.getByRole('dialog', { name: 'Export 2FA Accounts' });
    await expect(dialog).toBeVisible({ timeout: 10000 });

    // Step 1 (Select All is the default) -> Continue to re-auth.
    await expect(dialog.getByText('Export Alpha').first()).toBeVisible({ timeout: 10000 });
    await expect(dialog.getByText('Export Bravo').first()).toBeVisible();
    await dialog.getByRole('button', { name: 'Continue' }).click();

    const passwordInput = dialog.locator('#bulk-export-master-password');
    await expect(passwordInput).toBeVisible({ timeout: 10000 });

    // Wrong Master Password: generation is refused and an error is shown,
    // without ever leaving step 2.
    await passwordInput.fill(WRONG_PASSWORD);
    await dialog.getByRole('button', { name: 'Generate QR codes' }).click();

    const alert = dialog.getByRole('alert').first();
    await expect(alert).toBeVisible({ timeout: 10000 });
    await expect(alert).not.toBeEmpty();
    await expect(passwordInput).toBeVisible();
    await expect(dialog.locator('img')).toHaveCount(0);

    // Correct Master Password: QR batches are generated.
    await passwordInput.fill(MASTER_PASSWORD);
    await dialog.getByRole('button', { name: 'Generate QR codes' }).click();

    // Step 3: one batch (2 accounts <= 10/batch), QR blurred by default.
    await expect(dialog.getByText('Batch 1 of 1')).toBeVisible({ timeout: 15000 });
    const qrImage = dialog.locator('img').first();
    await expect(qrImage).toBeVisible({ timeout: 10000 });
    expect(await qrImage.evaluate((el) => el.className)).toContain('blur');

    // Reveal QR code removes the blur.
    await dialog.getByRole('button', { name: 'Reveal QR code' }).click();
    await expect
      .poll(async () => qrImage.evaluate((el) => el.className), { timeout: 5000 })
      .not.toContain('blur');

    // Close the modal via Done and prove nothing secret-bearing survives:
    // no migration URI, no QR data URL, no password value anywhere in the DOM.
    await dialog.getByRole('button', { name: 'Done' }).click();
    await expect(dialog).toBeHidden({ timeout: 10000 });

    const pageHtml = await ctx.page.locator('body').innerHTML();
    expect(pageHtml).not.toContain('otpauth-migration://');
    expect(pageHtml).not.toContain('data:image/png');

    const passwordValue = await ctx.page
      .locator('#bulk-export-master-password')
      .inputValue()
      .catch(() => null);
    expect(passwordValue === null || passwordValue === '').toBe(true);
  });
});
