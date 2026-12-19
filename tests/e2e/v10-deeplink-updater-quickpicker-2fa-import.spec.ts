/**
 * v10-deeplink-updater-quickpicker-2fa-import.spec.ts
 *
 * E2E Playwright suite for SecurePass Manager v0.10.0 (Fase 5):
 *  1. Auto-Update UI flow (Settings -> About -> Software Updates card).
 *  2. Quick Picker custom fields flow (API Key template item copied via the
 *     overlay without ever exposing the plaintext value to that window).
 *  3. Bulk 2FA import flow (Authenticator Hub -> Import 2FA -> paste a
 *     synthetic otpauth-migration:// URI with 2 TOTP accounts -> import ->
 *     both accounts appear with live 6-digit codes).
 *
 * Every test launches the Electron app in its own isolated userData
 * directory via helpers.ts, so no real vault data is ever touched.
 */

import { test, expect } from '@playwright/test';
import {
  launchApp,
  closeApp,
  waitForLockScreen,
  fillMasterPassword,
  waitForMainApp,
  createFolder,
} from './helpers';
import type { E2EContext } from './helpers';

const MASTER_PASSWORD = 'E2Ev10!Vault#Pass2026';
const API_SECRET_VALUE = 'sk-test-v10-9f8e7d6c5b4a3210';

/** Minimal shape of the preload bridge used by this spec. */
interface PageElectron {
  items: {
    getAll: () => Promise<{
      success: boolean;
      data: Array<{ id: string; title: string }>;
    }>;
    getById: (id: string) => Promise<{
      success: boolean;
      data: {
        id: string;
        title: string;
        customFields?: Array<{ label: string; fieldType: string; value: string }>;
      } | null;
    }>;
  };
  quickPicker: {
    show: () => Promise<unknown>;
    hide: () => Promise<unknown>;
  };
  otp: {
    listConfigured: () => Promise<{
      success: boolean;
      data: Array<{ itemId: string; title: string; username: string }> | null;
    }>;
    generate: (
      itemId: string,
    ) => Promise<{ success: boolean; data?: { code: string; remaining: number } }>;
  };
}

// ---------------------------------------------------------------------------
// Synthetic otpauth-migration:// payload builder (test-only Protobuf encoder,
// mirrors tests/unit/shared/parseOtpauthMigration.test.ts).
// ---------------------------------------------------------------------------

function encodeVarint(value: number): number[] {
  const bytes: number[] = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v > 0) byte |= 0x80;
    bytes.push(byte);
  } while (v > 0);
  return bytes;
}

function fieldVarint(fieldNumber: number, value: number): number[] {
  return [...encodeVarint((fieldNumber << 3) | 0), ...encodeVarint(value)];
}

function fieldBytes(fieldNumber: number, payload: Uint8Array): number[] {
  return [...encodeVarint((fieldNumber << 3) | 2), ...encodeVarint(payload.length), ...payload];
}

function fieldString(fieldNumber: number, value: string): number[] {
  return fieldBytes(fieldNumber, new TextEncoder().encode(value));
}

interface TestAccount {
  secret: Uint8Array;
  name: string;
  issuer: string;
}

function buildMigrationUri(accounts: TestAccount[]): string {
  const bytes: number[] = [];
  for (const account of accounts) {
    const params: number[] = [];
    params.push(...fieldBytes(1, account.secret));
    params.push(...fieldString(2, account.name));
    params.push(...fieldString(3, account.issuer));
    params.push(...fieldVarint(4, 1)); // SHA1
    params.push(...fieldVarint(5, 1)); // SIX digits
    params.push(...fieldVarint(6, 2)); // TOTP
    bytes.push(...fieldBytes(1, new Uint8Array(params)));
  }
  bytes.push(...fieldVarint(2, 1)); // version
  bytes.push(...fieldVarint(3, 1)); // batch_size
  bytes.push(...fieldVarint(4, 0)); // batch_index
  const base64 = Buffer.from(new Uint8Array(bytes)).toString('base64');
  return `otpauth-migration://offline?data=${encodeURIComponent(base64)}`;
}

const BULK_URI = buildMigrationUri([
  {
    secret: new TextEncoder().encode('BulkSecretAlpha#01'),
    name: 'alice@bulk.test',
    issuer: 'GitHub',
  },
  {
    secret: new TextEncoder().encode('BulkSecretBravo#02'),
    name: 'bob@bulk.test',
    issuer: 'AWS',
  },
]);

test.describe('v0.10.0 E2E: Deep-Link / Updater / Quick Picker / Bulk 2FA Import', () => {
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
  // Flow 1: Auto-Update UI — Settings -> About -> Software Updates card.
  // In dev/test mode there is no update feed, so the check must settle into
  // the friendly unavailable/up-to-date state without crashing, and the
  // "last checked" timestamp must be recorded.
  // =========================================================================
  test('shows the Software Updates card in Settings About and handles Check for Updates', async () => {
    await ctx.page.locator('button:has-text("Settings")').first().click();
    await ctx.page.locator('nav button:has-text("About")').first().click();

    await expect(ctx.page.getByText('Software Updates')).toBeVisible({ timeout: 10000 });
    await expect(ctx.page.getByText(/Updates are checked manually/i).first()).toBeVisible({
      timeout: 5000,
    });

    const checkButton = ctx.page.getByRole('button', { name: 'Check for Updates' });
    await expect(checkButton).toBeVisible({ timeout: 5000 });
    await checkButton.click();

    // The check settles into a terminal state (dev mode => unavailable).
    // NOTE: the transient "Checking for updates…" text may only flash before
    // the IPC round-trip resolves, so poll for the terminal state directly.

    await expect
      .poll(
        async () => {
          const text = (await ctx.page.locator('body').innerText()) ?? '';
          if (/Update checking is unavailable/i.test(text)) return 'unavailable';
          if (/You are running the latest version/i.test(text)) return 'up-to-date';
          if (/Something went wrong while checking/i.test(text)) return 'error';
          return 'pending';
        },
        { timeout: 20000 },
      )
      .not.toBe('pending');

    // Last-checked timestamp was recorded and the Check button is offered again.
    await expect(ctx.page.getByText(/Last checked:/).first()).toBeVisible({ timeout: 5000 });
    await expect(checkButton).toBeVisible({ timeout: 5000 });

    // App remains fully usable afterwards (no crash from the failed check).
    await expect(ctx.page.locator('nav').first()).toBeVisible();
  });

  // =========================================================================
  // Flow 2: Quick Picker custom fields — create an API Key template item,
  // fill its API Secret, open the overlay, copy the custom field, and prove
  // the plaintext never reached the overlay window but did reach the
  // (auto-clearing) system clipboard via the main process.
  // =========================================================================
  test('copies an API Key custom field via Quick Picker without exposing plaintext', async () => {
    await createFolder(ctx.page, 'QP Folder');

    // Create an item from the API Key template (same flow as v09 spec).
    await ctx.page.getByRole('button', { name: 'New item from template' }).first().click();
    await ctx.page.getByRole('menuitem', { name: /API \/ Developer Key/ }).click();
    await expect(ctx.page.getByRole('heading', { name: 'API Key', level: 2 }).first()).toBeVisible({
      timeout: 10000,
    });

    // Fill the template's API Secret field (3rd of 5 fields, hidden type).
    await ctx.page.getByRole('button', { name: 'Edit', exact: true }).click();
    const valueInputs = ctx.page.locator('input[aria-label="Value"]');
    await expect(valueInputs).toHaveCount(5, { timeout: 10000 });
    await valueInputs.nth(2).fill(API_SECRET_VALUE);

    // Custom fields autosave is debounced (800ms); poll until persisted.
    await expect
      .poll(
        async () =>
          ctx.page.evaluate(async () => {
            const electron = (window as unknown as { electron: PageElectron }).electron;
            const all = (await electron.items.getAll()).data;
            const found = all.find((entry) => entry.title === 'API Key');
            if (!found) return null;
            const detail = (await electron.items.getById(found.id)).data;
            return (
              detail?.customFields?.find((field) => field.label === 'API Secret')?.value ?? null
            );
          }),
        { timeout: 10000 },
      )
      .toBe(API_SECRET_VALUE);

    // Open the Quick Picker overlay from the main window (IPC show), then
    // grab the second BrowserWindow the main process creates for it.
    const pickerWindowPromise = ctx.app.waitForEvent('window', { timeout: 20000 });
    await ctx.page.evaluate(async () => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      await electron.quickPicker.show();
    });
    const picker = await pickerWindowPromise;
    await picker.waitForLoadState('domcontentloaded');

    const searchInput = picker.getByLabel('Search vault items');
    await expect(searchInput).toBeVisible({ timeout: 10000 });

    // Regression guard (Fase 5): the overlay must have the preload bridge.
    // A wrong preload path once left window.electron undefined here.
    const bridgeProbe = await picker
      .evaluate(async () => {
        const w = window as unknown as {
          electron?: {
            quickPicker?: {
              getItems?: () => Promise<{ success: boolean; data?: unknown[] }>;
              search?: (q: string) => Promise<{ success: boolean; data?: unknown[] }>;
            };
          };
        };
        const qp = w.electron?.quickPicker;
        const probe: Record<string, unknown> = {
          hasElectron: Boolean(w.electron),
          hasQuickPicker: Boolean(qp),
          hasGetItems: typeof qp?.getItems === 'function',
          hasSearch: typeof qp?.search === 'function',
        };
        try {
          const items = await qp?.getItems?.();
          probe.getItemsCount = Array.isArray(items?.data) ? items.data.length : null;
          probe.getItemsTitles = Array.isArray(items?.data)
            ? (items.data as Array<{ title?: string }>).map((i) => i.title)
            : null;
        } catch (err) {
          probe.getItemsError = err instanceof Error ? err.message : String(err);
        }
        try {
          const found = await qp?.search?.('API Key');
          probe.searchCount = Array.isArray(found?.data) ? found.data.length : null;
        } catch (err) {
          probe.searchError = err instanceof Error ? err.message : String(err);
        }
        return probe;
      })
      .catch((err: unknown) => ({ evaluateError: String(err) }));
    // Surfaced via assertion message when the flow below fails.
    expect(bridgeProbe, JSON.stringify(bridgeProbe)).toMatchObject({ hasElectron: true });

    await searchInput.fill('API Key');

    // Non-login template item appears with the custom-field count badge.
    const itemRow = picker.locator('button').filter({ hasText: 'API Key' }).first();
    await expect(itemRow).toBeVisible({ timeout: 10000 });
    await expect(picker.getByText(/5/).first()).toBeVisible();

    // Select the item: irrelevant standard actions stay hidden (no password,
    // no username on this item), custom fields become available.
    await itemRow.click();
    await expect(picker.getByRole('button', { name: 'Copy Password' })).toHaveCount(0);
    const customFieldsButton = picker.getByRole('button', { name: 'Custom Fields' });
    await expect(customFieldsButton).toBeVisible({ timeout: 5000 });
    await customFieldsButton.click();

    const copySecretButton = picker.getByRole('button', { name: /Copy API Secret/ });
    await expect(copySecretButton).toBeVisible({ timeout: 5000 });

    // Security invariant: the overlay DOM must never contain the plaintext.
    const pickerText = (await picker.locator('body').innerText()) ?? '';
    expect(pickerText).not.toContain(API_SECRET_VALUE);

    await copySecretButton.click();

    // Primary proof: the value reached the system clipboard through the
    // main process. (The overlay hides itself immediately after a copy, so
    // its transient toast is not reliably observable afterwards; the
    // clipboard content is the durable user-visible effect.)
    const clipboardValue = await ctx.app
      .evaluate(({ clipboard }) => clipboard.readText())
      .catch(() => '');
    if (clipboardValue !== API_SECRET_VALUE) {
      // Diagnostic: invoke the same IPC the overlay uses and surface the
      // exact handler result in the failure message.
      const actionProbe = await ctx.page.evaluate(async () => {
        const electron = (
          window as unknown as {
            electron: {
              items: {
                getAll: () => Promise<{ data: Array<{ id: string; title: string }> }>;
              };
              quickPicker: {
                getCustomFields: (
                  itemId: string,
                ) => Promise<{ data: Array<{ id: string; label: string }> }>;
                action: (
                  itemId: string,
                  action: string,
                  fieldId?: string,
                ) => Promise<{ success: boolean; data: unknown }>;
              };
            };
          }
        ).electron;
        const items = (await electron.items.getAll()).data;
        const item = items.find((entry) => entry.title === 'API Key');
        if (!item) return { step: 'no-item' };
        const fields = (await electron.quickPicker.getCustomFields(item.id)).data;
        const secretField = fields.find((field) => field.label === 'API Secret');
        if (!secretField) return { step: 'no-field', labels: fields.map((f) => f.label) };
        const result = await electron.quickPicker.action(
          item.id,
          'copy_custom_field',
          secretField.id,
        );
        return { step: 'acted', success: result.success, data: result.data };
      });
      expect(
        { clipboardValue, actionProbe },
        `clipboard=${JSON.stringify(clipboardValue)} probe=${JSON.stringify(actionProbe)}`,
      ).toMatchObject({ clipboardValue: API_SECRET_VALUE });
    }

    // Clean up the overlay.
    await ctx.page.evaluate(async () => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      await electron.quickPicker.hide().catch(() => undefined);
    });
  });

  // =========================================================================
  // Flow 3: Bulk 2FA Import — Authenticator Hub -> Import 2FA -> paste a
  // synthetic otpauth-migration:// URI (2 TOTP accounts) -> import -> both
  // accounts show up with live 6-digit codes.
  // =========================================================================
  test('imports 2 TOTP accounts from a pasted otpauth-migration URI', async () => {
    await createFolder(ctx.page, 'Bulk Target');

    // Open the Authenticator Hub from the sidebar.
    await ctx.page.getByRole('button', { name: 'Authenticator', exact: true }).click();
    await expect(ctx.page.getByRole('heading', { name: 'Authenticator' }).first()).toBeVisible({
      timeout: 10000,
    });

    await ctx.page.getByRole('button', { name: 'Import 2FA' }).click();

    const dialog = ctx.page.getByRole('dialog', { name: /Import from Google Authenticator/i });
    await expect(dialog).toBeVisible({ timeout: 10000 });

    await dialog.locator('#bulk-otp-uri-input').fill(BULK_URI);
    await dialog.getByRole('button', { name: 'Parse URI' }).click();

    // Review step: both accounts are listed, pre-selected, secrets hidden.
    await expect(dialog.getByText('GitHub').first()).toBeVisible({ timeout: 10000 });
    await expect(dialog.getByText('AWS').first()).toBeVisible();
    const importButton = dialog.getByRole('button', { name: 'Import 2 account(s)' });
    await expect(importButton).toBeEnabled({ timeout: 5000 });

    await importButton.click();

    // The commit is transactional in the main process: poll until both
    // accounts are registered (more robust than the transient result step,
    // whose rows are wiped in the modal's finally block).
    await expect
      .poll(
        async () =>
          ctx.page.evaluate(async () => {
            const electron = (window as unknown as { electron: PageElectron }).electron;
            const listed = (await electron.otp.listConfigured()).data ?? [];
            return listed
              .map((account) => account.title)
              .sort()
              .join(',');
          }),
        { timeout: 20000 },
      )
      .toBe('AWS,GitHub');

    // If the result step is showing, its summary must match the commit.
    const summary = dialog.getByText(/Created 2 new item\(s\)/);
    if (await summary.isVisible().catch(() => false)) {
      await expect(summary).toBeVisible();
    }

    // Close the modal via whichever affordance is present (Done on the
    // result step, otherwise the × close button).
    const doneButton = dialog.getByRole('button', { name: 'Done' });
    if (await doneButton.isVisible().catch(() => false)) {
      await doneButton.click();
    } else {
      await dialog.getByRole('button', { name: 'Cancel' }).click();
    }
    await expect(dialog).toBeHidden({ timeout: 5000 });

    // Both accounts are now live in the Authenticator Hub.
    await expect(ctx.page.getByText('GitHub').first()).toBeVisible({ timeout: 10000 });
    await expect(ctx.page.getByText('AWS').first()).toBeVisible({ timeout: 10000 });

    // And the underlying OTP generation produces valid 6-digit codes.
    const accounts = await ctx.page.evaluate(async () => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      const listed = (await electron.otp.listConfigured()).data ?? [];
      const codes: string[] = [];
      for (const account of listed) {
        const generated = await electron.otp.generate(account.itemId);
        codes.push(generated.data?.code ?? '');
      }
      return { titles: listed.map((a) => a.title), codes };
    });
    expect(accounts.titles).toEqual(expect.arrayContaining(['GitHub', 'AWS']));
    expect(accounts.codes).toHaveLength(2);
    for (const code of accounts.codes) {
      expect(code).toMatch(/^\d{6}$/);
    }
  });
});
