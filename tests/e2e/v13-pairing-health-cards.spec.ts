/**
 * v13-pairing-health-cards.spec.ts
 *
 * E2E Playwright suite for SecurePass Manager v0.13.0 (Fase 4):
 *  1. Trusted Browsers card in Settings -> Security: seeded trusted client is
 *     listed with fingerprint, revoke via ConfirmDialog removes it, persists
 *     to trusted-extensions.json, and records an audit event.
 *  2. Password Health shows the new weak-password reason codes
 *     (`too_short_8` and `common_password`) in human-readable form.
 *  3. Opt-in breach check (network stubbed in the main process) persists the
 *     result and surfaces a persistent breached-password banner on HomeView,
 *     saved results in Password Health, and a breach warning in ItemDetailView.
 */

import { test, expect } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

const MASTER_PASSWORD = 'E2Ev13!Vault#Pass2026';
const BREACHED_PASSWORD = 'Breached!V013Pass';
const CLEAN_PASSWORD = 'Clean!V013PassUnique';
const BREACH_COUNT = 42;

interface PageElectron {
  folders: {
    create: (
      parentId: string | null,
      name: string,
    ) => Promise<{ success: boolean; data?: { id: string }; error?: string }>;
    getTree: () => Promise<{
      success: boolean;
      data?: Array<{ id: string; name: string; children?: unknown[] }>;
      error?: string;
    }>;
  };
  items: {
    create: (
      folderId: string,
      fields: {
        title: string;
        username?: string;
        password?: string | null;
        url?: string;
      },
    ) => Promise<{ success: boolean; data?: { id: string; title: string }; error?: string }>;
  };
  health: {
    checkBreaches: () => Promise<{ success: boolean; error?: string }>;
  };
}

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

async function goHomeViaBreadcrumb(
  page: import('playwright').Page,
  folderName: string,
): Promise<void> {
  await page.locator(`[role="treeitem"]:has-text("${folderName}")`).first().click();
  const homeButton = page.locator('nav[aria-label="Breadcrumb"] button[aria-label="Go to home"]');
  try {
    await homeButton.first().waitFor({ state: 'visible', timeout: 2000 });
    await homeButton.first().click();
  } catch {
    // Some views navigate straight to Home when a folder is clicked.
  }
  await expect(page.getByRole('heading', { name: 'Home', level: 1 }).first()).toBeVisible({
    timeout: 10000,
  });
}

test.describe('v0.13.0 E2E: Extension Pairing, Health Engine & Card Autofill', () => {
  let ctx: E2EContext | null = null;
  let preseededDir: string | null = null;

  test.afterEach(async () => {
    if (ctx) {
      try {
        await closeApp(ctx);
      } catch {
        // App may already be closed after a failure.
      }
      ctx = null;
    }
    if (preseededDir) {
      try {
        rmSync(preseededDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup.
      }
      preseededDir = null;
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
  // Skenario 1: Trusted Browsers di Settings -> Security
  // =========================================================================
  test('lists seeded trusted browsers, revokes access via ConfirmDialog, persists removal, and logs audit event', async () => {
    const root = join(process.cwd(), 'test-data', 'e2e-user-data');
    const dir = join(root, `v13-trusted-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(dir, { recursive: true });
    preseededDir = dir;

    const extensionId = `chrome-extension://${'a'.repeat(32)}`;
    const trustPath = join(dir, 'trusted-extensions.json');
    const now = Date.now();
    writeFileSync(
      trustPath,
      JSON.stringify(
        {
          version: 1,
          clients: [
            {
              clientId: 'client_e2e_trusted_001',
              extensionId,
              origin: extensionId,
              label: 'E2E Seeded Browser',
              browser: 'chrome',
              identityPublicKey: 'VEZTRTIzc2VlZGVkSWRlbnRpdHlQdWJsaWNLZXk=',
              keyFingerprint: '1a2b3c4d',
              pairedAt: now - 86_400_000,
              lastSeenAt: now - 60_000,
            },
          ],
        },
        null,
        2,
      ),
      'utf-8',
    );

    const { page } = await launchAndUnlock(dir);
    await openSettingsSecurity(page);

    await expect(page.getByRole('heading', { name: 'Trusted Browsers' }).first()).toBeVisible({
      timeout: 10000,
    });
    await expect(page.getByText('E2E Seeded Browser').first()).toBeVisible({ timeout: 10000 });
    await expect(page.getByText('Key fingerprint: 1a2b3c4d').first()).toBeVisible();
    await expect(page.getByText(/Last seen: /).first()).toBeVisible();

    // Revoke guarded by ConfirmDialog.
    await page.getByRole('button', { name: 'Revoke', exact: true }).first().click();
    const confirmDialog = page.getByRole('dialog', { name: 'Revoke trusted browser?' });
    await expect(confirmDialog).toBeVisible({ timeout: 10000 });
    await expect(confirmDialog).toContainText('E2E Seeded Browser');
    await confirmDialog.getByRole('button', { name: 'Revoke Access' }).click();
    await expect(confirmDialog).toBeHidden({ timeout: 10000 });

    await expect(page.getByText('No browsers are paired yet.')).toBeVisible({ timeout: 10000 });
    await expect(page.getByText('E2E Seeded Browser')).toHaveCount(0);

    // Persisted trust store no longer contains the client.
    const stored = JSON.parse(readFileSync(trustPath, 'utf-8')) as { clients: unknown[] };
    expect(stored.clients).toEqual([]);

    // Switch sections to reload the audit log and verify the revoke event.
    await page.locator('nav button:has-text("General")').first().click();
    await expect(page.getByRole('heading', { name: 'General' }).first()).toBeVisible({
      timeout: 10000,
    });
    await page.locator('nav button:has-text("Security")').first().click();
    await expect(page.getByText('Browser extension access revoked').first()).toBeVisible({
      timeout: 10000,
    });
    await dismissDebugPanelIfOpen(page);
  });

  // =========================================================================
  // Skenario 2: Alasan weak password baru di Password Health
  // =========================================================================
  test('shows human-readable weak-password reason codes in Password Health', async () => {
    const { page } = await launchAndUnlock();

    const seeded = await page.evaluate(async () => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      const folder = await electron.folders.create(null, 'Health Folder');
      if (!folder.success || !folder.data) {
        throw new Error(`Failed to create folder: ${folder.error ?? 'unknown'}`);
      }
      const shortItem = await electron.items.create(folder.data.id, {
        title: 'Weak Short',
        username: 'short@example.com',
        password: 'abc123',
        url: 'https://short.example',
      });
      if (!shortItem.success) {
        throw new Error(`Failed to create Weak Short: ${shortItem.error ?? 'unknown'}`);
      }
      const commonItem = await electron.items.create(folder.data.id, {
        title: 'Weak Common',
        username: 'common@example.com',
        password: 'MyPassword123!x',
        url: 'https://common.example',
      });
      if (!commonItem.success) {
        throw new Error(`Failed to create Weak Common: ${commonItem.error ?? 'unknown'}`);
      }
      return { shortId: shortItem.data?.id, commonId: commonItem.data?.id };
    });
    expect(seeded.shortId).toBeTruthy();
    expect(seeded.commonId).toBeTruthy();

    // Open Password Health from the sidebar.
    await page.locator('aside button:has-text("Password Health")').first().click();
    await expect(page.getByText('Weak Passwords (2)').first()).toBeVisible({ timeout: 10000 });

    await expect(page.getByText('Weak Short').first()).toBeVisible();
    await expect(page.getByText('Shorter than 8 characters').first()).toBeVisible();
    await expect(page.getByText('Weak Common').first()).toBeVisible();
    await expect(page.getByText('Contains a common password or word').first()).toBeVisible();
    await dismissDebugPanelIfOpen(page);
  });

  // =========================================================================
  // Skenario 3: Banner breached persisten di HomeView & ItemDetailView
  // =========================================================================
  test('persists breach results and shows breached banners in HomeView, Password Health, and ItemDetailView', async () => {
    const { page } = await launchAndUnlock();

    await createFolder(page, 'Breach Folder');

    const seeded = await page.evaluate(
      async ({ breachedPassword, cleanPassword }) => {
        const electron = (window as unknown as { electron: PageElectron }).electron;
        const tree = await electron.folders.getTree();
        if (!tree.success || !tree.data) {
          throw new Error(`Failed to load folder tree: ${tree.error ?? 'unknown'}`);
        }
        const findFolder = (
          nodes: Array<{ id: string; name: string; children?: unknown[] }>,
        ): { id: string; name: string } | null => {
          for (const node of nodes) {
            if (node.name === 'Breach Folder') return node;
            const found = findFolder(
              (node.children ?? []) as Array<{ id: string; name: string; children?: unknown[] }>,
            );
            if (found) return found;
          }
          return null;
        };
        const folder = findFolder(tree.data);
        if (!folder) {
          throw new Error('Breach Folder not found in tree');
        }
        const breached = await electron.items.create(folder.id, {
          title: 'Breached Login',
          username: 'breached@example.com',
          password: breachedPassword,
          url: 'https://breach.example',
        });
        if (!breached.success) {
          throw new Error(`Failed to create Breached Login: ${breached.error ?? 'unknown'}`);
        }
        const clean = await electron.items.create(folder.id, {
          title: 'Clean Login',
          username: 'clean@example.com',
          password: cleanPassword,
          url: 'https://clean.example',
        });
        if (!clean.success) {
          throw new Error(`Failed to create Clean Login: ${clean.error ?? 'unknown'}`);
        }
        return { folderId: folder.id, breachedId: breached.data?.id };
      },
      { breachedPassword: BREACHED_PASSWORD, cleanPassword: CLEAN_PASSWORD },
    );
    expect(seeded.breachedId).toBeTruthy();

    // Stub fetch in the Electron main process with deterministic HIBP range data.
    const hash = createHash('sha1').update(BREACHED_PASSWORD, 'utf8').digest('hex').toUpperCase();
    const prefix = hash.slice(0, 5);
    const suffix = hash.slice(5);
    await ctx!.app.evaluate(
      (_electron, config) => {
        const target = globalThis as unknown as {
          fetch: (input: unknown) => Promise<{
            status: number;
            ok: boolean;
            text: () => Promise<string>;
            body: { cancel: () => Promise<void> };
          }>;
        };
        target.fetch = async (input: unknown) => {
          const url = typeof input === 'string' ? input : '';
          const requestPrefix = url.split('/').pop() ?? '';
          const lines = ['0000000000000000000000000000000000:5'];
          if (requestPrefix === config.prefix) {
            lines.push(`${config.suffix}:${config.count}`);
          }
          return {
            status: 200,
            ok: true,
            text: async () => `${lines.join('\r\n')}\r\n`,
            body: { cancel: async () => undefined },
          };
        };
      },
      { prefix, suffix, count: BREACH_COUNT },
    );

    // Run the opt-in breach check through the UI (ConfirmDialog guarded).
    await page.locator('aside button:has-text("Password Health")').first().click();
    await page.getByRole('button', { name: 'Check Compromised Passwords' }).click();
    const breachDialog = page.getByRole('dialog', { name: 'Check for breached passwords?' });
    await expect(breachDialog).toBeVisible({ timeout: 10000 });
    await breachDialog.getByRole('button', { name: 'Start check' }).click();
    await expect(breachDialog).toBeHidden({ timeout: 10000 });

    await expect(page.getByText('found in 42 breaches', { exact: false }).first()).toBeVisible({
      timeout: 15000,
    });
    await expect(
      page.getByText('Showing saved results from your last opt-in breach check.').first(),
    ).toBeVisible({ timeout: 10000 });

    // Go to HomeView via folder + breadcrumb; persistent breach banner appears.
    await goHomeViaBreadcrumb(page, 'Breach Folder');
    await expect(page.getByText('1 password(s) found in known data breaches').first()).toBeVisible({
      timeout: 10000,
    });
    await page.getByRole('button', { name: 'Review Breached Passwords' }).click();

    // Password Health reloads the saved cache from the DB.
    await expect(
      page.getByText('Showing saved results from your last opt-in breach check.').first(),
    ).toBeVisible({ timeout: 10000 });
    await expect(page.getByText('Found in 42 breaches').first()).toBeVisible();
    const breachRow = page
      .locator('div.cursor-pointer')
      .filter({ hasText: 'Found in 42 breaches' })
      .first();
    await expect(breachRow).toContainText('Breached Login');
    await breachRow.click();

    // ItemDetailView shows the breach warning banner.
    await expect(
      page.getByRole('heading', { name: 'Breached Login', level: 2 }).first(),
    ).toBeVisible({ timeout: 10000 });
    await expect(
      page.getByText('This password appeared in 42 data breach(es). Change it now.').first(),
    ).toBeVisible({ timeout: 10000 });
    await expect(page.getByRole('button', { name: 'Open Generator' }).first()).toBeVisible();

    // Banner persists when returning to HomeView.
    await goHomeViaBreadcrumb(page, 'Breach Folder');
    await expect(page.getByText('1 password(s) found in known data breaches').first()).toBeVisible({
      timeout: 10000,
    });
    await dismissDebugPanelIfOpen(page);
  });
});
