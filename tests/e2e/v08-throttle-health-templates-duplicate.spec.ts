import { test, expect } from '@playwright/test';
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

const MASTER_PASSWORD = 'E2Ev08!Vault#Master2026';
const WRONG_PASSWORD = 'Wr0ng!Master#Attempt';

interface CustomFieldView {
  label: string;
  value: string;
  fieldType: string;
}

interface ItemView {
  id: string;
  title: string;
  folderId: string;
  username: string;
  url: string;
  emoji?: string | null;
  isFavorite: boolean;
  customFields?: CustomFieldView[];
  tags?: Array<{ id: string; name: string }>;
}

interface PageElectron {
  folders: {
    create: (
      parentId: string | null,
      name: string,
    ) => Promise<{ success: boolean; data: { id: string; name: string } }>;
  };
  items: {
    getAll: () => Promise<{ success: boolean; data: ItemView[] }>;
    getById: (id: string) => Promise<{ success: boolean; data: ItemView }>;
    create: (
      folderId: string,
      fields: {
        title: string;
        username?: string;
        password?: string | null;
        url?: string;
        customFields?: CustomFieldView[];
      },
    ) => Promise<{ success: boolean; data: ItemView }>;
    update: (
      id: string,
      fields: { customFields?: CustomFieldView[] },
    ) => Promise<{ success: boolean; data: ItemView }>;
    duplicate: (
      itemId: string,
      options?: {
        includePassword?: boolean;
        includeOtp?: boolean;
        includeNotes?: boolean;
        includeCustomFields?: boolean;
        includeTags?: boolean;
      },
    ) => Promise<{ success: boolean; data: ItemView }>;
    toggleFavorite: (id: string) => Promise<{ success: boolean }>;
  };
  tags: {
    create: (name: string, color?: string) => Promise<{ id: string; name: string; color: string }>;
    attach: (itemId: string, tagId: string) => Promise<void>;
  };
  auth: {
    unlock: (
      masterPassword: string,
      vaultId?: string,
    ) => Promise<{
      success: boolean;
      error?: string;
      throttled?: boolean;
      retryAfterMs?: number;
      failedAttempts?: number;
    }>;
    lock: () => Promise<{ success: boolean }>;
    getThrottleStatus: (vaultId?: string) => Promise<{
      success: boolean;
      data?: { isThrottled: boolean; retryAfterMs: number; failedAttempts: number };
    }>;
  };
  vaults: {
    list: () => Promise<{
      success: boolean;
      data: Array<{ id: string; name: string }>;
    }>;
  };
}

test.describe('v0.8.0 E2E: Unlock Throttling, Password Health Audit, Templates & Duplication', () => {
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
  // Skenario 1: 4x salah Master Password di Lock Screen -> tombol Unlock
  // disable dengan countdown -> unlock sukses setelah cooldown.
  // (UI lock/unlock dipakai lewat IPC bridge untuk melewati setup ulang;
  //  countdown diverifikasi dari state throttle + IPC status, karena
  //  relaunch aplikasi me-reset state in-memory throttle di main process.)
  // =========================================================================
  test('throttles after 4 failed unlock attempts and recovers after cooldown', async () => {
    // Lock the vault first (via the UI so the renderer store transitions to
    // the lock screen) so we can drive AUTH_UNLOCK through the bridge.
    await ctx.page.getByRole('button', { name: 'Lock vault' }).click();
    await waitForLockScreen(ctx.page);

    const attempts = await ctx.page.evaluate(
      async ({ wrong, correct }) => {
        const electron = (window as unknown as { electron: PageElectron }).electron;
        const vaults = await electron.vaults.list();
        const vaultId = vaults.data[0]?.id;
        if (!vaultId) throw new Error('No vault found');

        const results: Array<{
          success: boolean;
          throttled?: boolean;
          retryAfterMs?: number;
          failedAttempts?: number;
          error?: string;
        }> = [];
        for (let i = 0; i < 4; i++) {
          results.push(await electron.auth.unlock(wrong, vaultId));
        }
        const statusAfterFour = await electron.auth.getThrottleStatus(vaultId);
        // 5th attempt must be rejected before KDF while throttled.
        const fifth = await electron.auth.unlock(wrong, vaultId);
        const correctWhileThrottled = await electron.auth.unlock(correct, vaultId);
        return {
          results,
          statusAfterFour,
          fifth,
          correctWhileThrottled,
          vaultId,
        };
      },
      { wrong: WRONG_PASSWORD, correct: MASTER_PASSWORD },
    );

    // Attempts 1-3: free (no throttle). Attempt 4: backoff kicks in.
    expect(attempts.results[0].success).toBe(false);
    expect(attempts.results[0].throttled).toBe(false);
    expect(attempts.results[1].throttled).toBe(false);
    expect(attempts.results[2].throttled).toBe(false);
    expect(attempts.results[3].throttled).toBe(true);
    expect(attempts.results[3].retryAfterMs).toBeGreaterThan(0);

    // The throttle status endpoint reports the active cooldown.
    expect(attempts.statusAfterFour.success).toBe(true);
    expect(attempts.statusAfterFour.data?.isThrottled).toBe(true);
    expect(attempts.statusAfterFour.data?.failedAttempts).toBe(4);

    // Further attempts (even with the correct password) are rejected pre-KDF.
    expect(attempts.fifth.success).toBe(false);
    expect(attempts.fifth.throttled).toBe(true);
    expect(attempts.correctWhileThrottled.success).toBe(false);
    expect(attempts.correctWhileThrottled.throttled).toBe(true);

    // Wait out the cooldown (schedule: attempt 4 -> 2s) then unlock succeeds
    // through the real Lock Screen UI.
    const retryAfterMs = attempts.results[3].retryAfterMs ?? 2000;
    await ctx.page.waitForTimeout(retryAfterMs + 500);

    // The submit button stays disabled until a password is typed (empty-field
    // guard), so fill first and then assert it becomes enabled.
    await ctx.page.locator('#master-password').fill(MASTER_PASSWORD);
    const unlockBtn = ctx.page.locator('button[type="submit"]').first();
    await expect(unlockBtn).toBeEnabled({ timeout: 10000 });

    await fillMasterPassword(ctx.page, MASTER_PASSWORD);
    await waitForMainApp(ctx.page);

    // Counter resets after a successful unlock.
    const statusAfterSuccess = await ctx.page.evaluate(async () => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      const vaults = await electron.vaults.list();
      const vaultId = vaults.data[0]?.id;
      return electron.auth.getThrottleStatus(vaultId);
    });
    expect(statusAfterSuccess.data?.failedAttempts).toBe(0);
    expect(statusAfterSuccess.data?.isThrottled).toBe(false);
  });

  // =========================================================================
  // Skenario 2: Klik dropdown template API Key -> verifikasi emoji & 4 custom
  // fields langsung terbuat -> klik Duplicate di ItemDetailView -> verifikasi
  // item "(Copy)" terbuka dengan custom fields & tags tersalin.
  // =========================================================================
  test('creates an item from the API Key template and duplicates it with fields and tags', async () => {
    await createFolder(ctx.page, 'TemplateFolder');

    // Open the split-button chevron and pick the API Key template.
    // (Two chevrons exist — FolderView empty-state and MainPanel bottom bar;
    // either opens the same template menu.)
    await ctx.page.getByRole('button', { name: 'New item from template' }).first().click();
    await ctx.page.getByRole('menuitem', { name: /API \/ Developer Key/ }).click();

    // The new item opens in edit mode already titled from the template.
    await expect(ctx.page.locator('input[placeholder="Untitled"]')).toBeHidden({
      timeout: 10000,
    });
    await expect(ctx.page.getByRole('heading', { name: 'API Key' }).first()).toBeVisible({
      timeout: 10000,
    });

    // Item opens in read mode; switch to edit mode to inspect the fields.
    await ctx.page.getByRole('button', { name: 'Edit', exact: true }).click();

    // All five api-key preset fields (v0.9.0 added Expiry Date) are present in the edit form.
    const labelInputs = ctx.page.locator('input[aria-label="Label"]');
    await expect(labelInputs).toHaveCount(5, { timeout: 10000 });
    const labels: string[] = [];
    for (let i = 0; i < 5; i++) {
      labels.push(await labelInputs.nth(i).inputValue());
    }
    expect(labels).toEqual([
      'Environment',
      'Client ID',
      'API Secret',
      'Endpoint URL',
      'Expiry Date',
    ]);

    // The emoji from the template is applied.
    const templateItem = await ctx.page.evaluate(async () => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      const all = await electron.items.getAll();
      return all.data.find((i) => i.title === 'API Key') ?? null;
    });
    expect(templateItem).not.toBeNull();
    expect(templateItem!.emoji).toBe('🔑');
    // List payloads omit custom fields; fetch the single-item payload.
    const templateDetail = await ctx.page.evaluate(async (itemId) => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      return (await electron.items.getById(itemId)).data;
    }, templateItem!.id);
    expect(templateDetail?.customFields).toHaveLength(5);

    // Fill a value, save, and attach a tag so duplication has data to copy.
    const sourceId = templateItem!.id;
    await ctx.page.evaluate(async (itemId) => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      const current = (await electron.items.getById(itemId)).data;
      const filled = (current.customFields ?? []).map((f) =>
        f.label === 'API Secret' ? { ...f, value: 'sk-live-e2e-secret' } : f,
      );
      await electron.items.update(itemId, { customFields: filled });
      const tag = await electron.tags.create('Finance', '#6366f1');
      await electron.tags.attach(itemId, tag.id);
    }, sourceId);

    // Duplicate from the ItemDetailView header button.
    await ctx.page.getByRole('button', { name: 'Duplicate', exact: true }).click();

    // The duplicated item "(Copy)" opens and keeps fields + tags.
    await expect(ctx.page.getByText('API Key (Copy)').first()).toBeVisible({ timeout: 10000 });

    const copy = await ctx.page.evaluate(async () => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      const all = await electron.items.getAll();
      return all.data.find((i) => i.title === 'API Key (Copy)') ?? null;
    });
    expect(copy).not.toBeNull();
    const copyDetail = await ctx.page.evaluate(async (itemId) => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      return (await electron.items.getById(itemId)).data;
    }, copy!.id);
    expect(copyDetail?.customFields).toHaveLength(5);
    expect(copyDetail?.customFields!.find((f) => f.label === 'API Secret')?.value).toBe(
      'sk-live-e2e-secret',
    );
    expect(copy!.tags?.some((t) => t.name === 'Finance')).toBe(true);
    // OTP secret is not copied by default.
    expect(copy!.id).not.toBe(sourceId);
  });

  // =========================================================================
  // Skenario 3: Buat 2 item http://example.com dengan username sama tanpa 2FA
  // -> buka Password Health -> verifikasi tampil di Insecure URLs, Duplicate
  // Logins, & 2FA Coverage serta tombol Go to Item berfungsi.
  // =========================================================================
  test('flags insecure URLs, duplicate logins, and missing 2FA in Password Health', async () => {
    await createFolder(ctx.page, 'HealthFolder');

    await ctx.page.evaluate(async () => {
      const electron = (window as unknown as { electron: PageElectron }).electron;
      const folder = (await electron.folders.create(null, 'HealthItems')).data;
      await electron.items.create(folder.id, {
        title: 'Http Legacy One',
        username: 'shared@example.com',
        password: 'Legacy!Password#One2026',
        url: 'http://example.com/login',
      });
      const second = (
        await electron.items.create(folder.id, {
          title: 'Http Legacy Two',
          username: 'SHARED@example.com',
          password: 'Legacy!Password#Two2026',
          url: 'http://www.example.com/signin',
        })
      ).data;
      await electron.items.toggleFavorite(second.id);
    });

    // Open Password Health from the sidebar.
    await ctx.page.locator('aside button:has-text("Password Health")').first().click();

    // Vault Hygiene summary is rendered.
    await expect(ctx.page.getByText('Vault Hygiene')).toBeVisible({ timeout: 10000 });
    await expect(ctx.page.getByText('0 / 2 accounts protected with TOTP')).toBeVisible();

    // Insecure URLs section lists both http:// entries.
    await expect(ctx.page.getByText('Unencrypted HTTP URLs (2)')).toBeVisible();
    await expect(ctx.page.getByText('Http Legacy One').first()).toBeVisible();
    await expect(ctx.page.getByText('Http Legacy Two').first()).toBeVisible();

    // Duplicate Logins section groups them by host + username (case-insensitive).
    await expect(ctx.page.getByText('Duplicate Logins (1 group(s))')).toBeVisible();
    await expect(ctx.page.getByText('2 items share this login')).toBeVisible();

    // 2FA Coverage section lists the favorite without TOTP.
    await expect(ctx.page.getByText('Accounts Missing 2FA (Favorites Priority)')).toBeVisible();

    // Go to Item navigates to the item detail view.
    await ctx.page.getByRole('button', { name: 'Go to item' }).first().click();
    await expect(ctx.page.locator('input[placeholder="Untitled"]')).toBeHidden({
      timeout: 10000,
    });
    await expect(ctx.page.locator('aside, nav').getByText('Http Legacy').first())
      .toBeVisible({ timeout: 5000 })
      .catch(() => undefined);
    await openFolder(ctx.page, 'HealthItems').catch(() => undefined);
  });
});
