/**
 * v12-autolock-keyfile-audit-log.spec.ts
 *
 * E2E Playwright suite for SecurePass Manager v0.12.0 (Fase 5):
 *  1. Enable Optional Keyfile (.spkey) from Settings -> Security.
 *  2. Lock the vault, verify unlock is rejected without a keyfile and with
 *     the wrong keyfile, then succeeds with the correct `.spkey`.
 *  3. Verify that `keyfile_enabled`, `unlock_failed`, and `vault_unlocked`
 *     events appear in Settings -> Security Activity Log, then Clear Log.
 *  4. Verify the Main-Process Auto-Lock Watchdog status IPC surface.
 */

import { test, expect } from '@playwright/test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  launchApp,
  closeApp,
  waitForLockScreen,
  fillMasterPassword,
  waitForMainApp,
} from './helpers';
import type { E2EContext } from './helpers';

const MASTER_PASSWORD = 'E2Ev12!Vault#Pass2026';

interface PageElectron {
  auth: {
    getAutoLockStatus: () => Promise<{
      success: boolean;
      data?: {
        isEnabled: boolean;
        remainingMs: number | null;
        showWarning: boolean;
        autoLockTimeMs: number;
      };
      error?: string;
    }>;
    extendAutoLock: () => Promise<{ success: boolean }>;
    sendActivityHeartbeat: () => Promise<{ success: boolean }>;
  };
}

async function mockSaveDialog(ctx: E2EContext, filePath: string): Promise<void> {
  await ctx.app.evaluate(({ dialog }, targetPath) => {
    dialog.showSaveDialog = async () => ({
      canceled: false,
      filePath: targetPath,
    });
  }, filePath);
}

async function mockOpenDialog(ctx: E2EContext, filePath: string): Promise<void> {
  await ctx.app.evaluate(({ dialog }, targetPath) => {
    dialog.showOpenDialog = async () => ({
      canceled: false,
      filePaths: [targetPath],
    });
  }, filePath);
}

/**
 * Renderer errors auto-open the debug panel overlay (z-210), which blocks
 * pointer events. Close it if present before continuing UI interactions.
 */
async function dismissDebugPanelIfOpen(page: import('playwright').Page): Promise<void> {
  const closeButton = page.getByRole('button', { name: 'Close debug panel' });
  try {
    await closeButton.waitFor({ state: 'visible', timeout: 750 });
    await closeButton.click();
    await closeButton.waitFor({ state: 'hidden', timeout: 3000 });
  } catch {
    // Panel was not open.
  }
}

async function openSettingsSecurity(page: import('playwright').Page): Promise<void> {
  await page.locator('button:has-text("Settings")').first().click();
  await page.locator('nav button:has-text("Security")').first().click();
  await expect(page.getByRole('heading', { name: 'Security' }).first()).toBeVisible({
    timeout: 10000,
  });
}

test.describe('v0.12.0 E2E: Auto-Lock, Keyfile, and Audit Log', () => {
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

  test('enables keyfile, enforces it on unlock, records audit events, clears log, and exposes watchdog status', async () => {
    const page = ctx.page;
    const keyfilePath = join(ctx.userDataDir, 'v12-vault-keyfile.spkey');
    const wrongKeyfilePath = join(ctx.userDataDir, 'v12-wrong-keyfile.spkey');
    writeFileSync(wrongKeyfilePath, 'this-is-not-the-right-keyfile-content', 'utf-8');

    // ---------------------------------------------------------------------
    // 1. Enable Keyfile from Settings -> Security (Generate .spkey)
    // ---------------------------------------------------------------------
    await openSettingsSecurity(page);

    const keyfileCard = page
      .locator('label', { hasText: 'Keyfile Protection (2FA at Rest)' })
      .locator('..');
    await expect(keyfileCard).toBeVisible({ timeout: 10000 });
    await keyfileCard.getByRole('button', { name: 'Enable Keyfile' }).click();

    await mockSaveDialog(ctx, keyfilePath);
    await keyfileCard.getByRole('button', { name: 'Generate .spkey' }).click();
    await expect(keyfileCard.getByText('v12-vault-keyfile.spkey').first()).toBeVisible({
      timeout: 10000,
    });
    expect(existsSync(keyfilePath)).toBe(true);

    const keyfilePasswordInput = keyfileCard.locator('input[type="password"]');
    await keyfilePasswordInput.fill(MASTER_PASSWORD);
    await keyfileCard.getByRole('button', { name: 'Enable Keyfile' }).click();

    await expect(keyfileCard.getByText('Keyfile protection is enabled')).toBeVisible({
      timeout: 15000,
    });
    await expect(keyfileCard.getByText(/Keyfile ID: [0-9a-f]{8}/)).toBeVisible({ timeout: 10000 });

    // ---------------------------------------------------------------------
    // 2. Lock the vault and verify keyfile enforcement on unlock
    // ---------------------------------------------------------------------
    await page.getByRole('button', { name: 'Lock vault' }).click();
    await waitForLockScreen(page);

    // Selected vault requires a keyfile -> Browse Keyfile + expected ID show.
    await expect(page.getByRole('button', { name: 'Browse Keyfile' })).toBeVisible({
      timeout: 10000,
    });
    await expect(page.getByText(/Expected ID: [0-9a-f]{8}/)).toBeVisible();

    // Unlock without a keyfile is rejected client-side.
    await page.locator('#master-password').fill(MASTER_PASSWORD);
    await page.locator('form button[type="submit"]').click();
    await expect(
      page.getByRole('alert').filter({ hasText: /Please select your keyfile/i }),
    ).toBeVisible({ timeout: 10000 });

    // Wrong keyfile -> client-side mismatch warning before any throttle hit.
    await mockOpenDialog(ctx, wrongKeyfilePath);
    await page.getByRole('button', { name: 'Browse Keyfile' }).click();
    await expect(
      page.getByRole('alert').filter({ hasText: /does not match this vault/i }),
    ).toBeVisible({ timeout: 10000 });
    await dismissDebugPanelIfOpen(page);

    // Correct keyfile + wrong password -> cryptographic unlock refused.
    await mockOpenDialog(ctx, keyfilePath);
    await page.getByRole('button', { name: 'Browse Keyfile' }).click();
    await expect(page.getByText(/Selected keyfile ID: [0-9a-f]{8}/)).toBeVisible({
      timeout: 10000,
    });
    await page.locator('#master-password').fill('E2Ev12!Wrong#Pass0000');
    await page.locator('form button[type="submit"]').click();
    await expect(
      page.getByRole('alert').filter({ hasText: /Invalid master password/i }),
    ).toBeVisible({ timeout: 15000 });
    await dismissDebugPanelIfOpen(page);

    // Correct keyfile + correct password -> unlock succeeds. The failed
    // attempt cleared the transient keyfile selection, so re-select it.
    await mockOpenDialog(ctx, keyfilePath);
    await page.getByRole('button', { name: 'Browse Keyfile' }).click();
    await expect(page.getByText(/Selected keyfile ID: [0-9a-f]{8}/)).toBeVisible({
      timeout: 10000,
    });
    await page.locator('#master-password').fill(MASTER_PASSWORD);
    await page.locator('form button[type="submit"]').click();
    await waitForMainApp(page);

    // ---------------------------------------------------------------------
    // 3. Audit events visible in Settings -> Security Activity Log
    // ---------------------------------------------------------------------
    await openSettingsSecurity(page);

    await expect(page.getByText('Keyfile enabled', { exact: true }).first()).toBeVisible({
      timeout: 10000,
    });
    await expect(page.getByText('Failed unlock attempt', { exact: true }).first()).toBeVisible({
      timeout: 10000,
    });
    await expect(page.getByText('Vault unlocked', { exact: true }).first()).toBeVisible({
      timeout: 10000,
    });

    // Clear Log (guarded by ConfirmDialog).
    await page.getByRole('button', { name: 'Clear Log' }).first().click();
    const confirmDialog = page.getByRole('dialog', {
      name: 'Clear Security Activity Log?',
    });
    await expect(confirmDialog).toBeVisible({ timeout: 10000 });
    await confirmDialog.getByRole('button', { name: 'Clear Log' }).click();
    await expect(confirmDialog).toBeHidden({ timeout: 10000 });

    await expect(
      page.getByText('Security activity log cleared', { exact: true }).first(),
    ).toBeVisible({ timeout: 10000 });
    await expect(page.getByText('Failed unlock attempt', { exact: true })).toHaveCount(0);
    await expect(page.getByText('Keyfile enabled', { exact: true })).toHaveCount(0);

    // ---------------------------------------------------------------------
    // 4. Main-process auto-lock watchdog status
    // ---------------------------------------------------------------------
    const watchdog = await page.evaluate(async () => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      const status = await electron.auth.getAutoLockStatus();
      const extend = await electron.auth.extendAutoLock();
      const heartbeat = await electron.auth.sendActivityHeartbeat();
      return { status, extendSuccess: extend.success, heartbeatSuccess: heartbeat.success };
    });

    expect(watchdog.status.success).toBe(true);
    expect(watchdog.status.data).toBeDefined();
    expect(watchdog.status.data!.isEnabled).toBe(true);
    expect(watchdog.status.data!.autoLockTimeMs).toBeGreaterThan(0);
    expect(typeof watchdog.status.data!.showWarning).toBe('boolean');
    expect(
      watchdog.status.data!.remainingMs === null ||
        typeof watchdog.status.data!.remainingMs === 'number',
    ).toBe(true);
    expect(watchdog.extendSuccess).toBe(true);
    expect(watchdog.heartbeatSuccess).toBe(true);
  });
});
