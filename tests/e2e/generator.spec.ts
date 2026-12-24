import { test, expect } from '@playwright/test';
import {
  launchApp,
  closeApp,
  waitForLockScreen,
  waitForMainApp,
  fillMasterPassword,
  createFolder,
  openFolder,
  createItem,
  getItemByTitle,
} from './helpers';
import type { E2EContext } from './helpers';
import type { Page } from 'playwright';

const MASTER_PASSWORD = 'E2EGenerator!P@ss2024';

interface PageItemsElectron {
  items: {
    getById: (id: string) => Promise<{
      success: boolean;
      data: { id: string; password: string } | null;
    }>;
  };
}

/** Open the password generator modal from the current item detail view. */
async function openGenerator(page: Page) {
  await page.locator('button:has-text("Generate Password")').first().click();
  const dialog = page.getByRole('dialog', { name: 'Password Generator' });
  await expect(dialog).toBeVisible({ timeout: 5000 });
  return dialog;
}

async function setupItem(page: Page, folderName: string, title: string): Promise<void> {
  await createFolder(page, folderName);
  await openFolder(page, folderName);
  await createItem(page, title);
}

test.describe('Password Generator E2E', () => {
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
  // 9.3.5: Password generator — generate, customize, copy, use in item
  // =========================================================================
  test('should open password generator', async () => {
    await setupItem(ctx.page, 'Generator Test', 'Generator Item');
    const dialog = await openGenerator(ctx.page);

    const passwordTab = dialog.getByRole('button', { name: 'Password', exact: true });
    const passphraseTab = dialog.getByRole('button', { name: 'Passphrase', exact: true });
    await expect(passwordTab).toHaveAttribute('aria-pressed', 'true');
    await expect(passphraseTab).toHaveAttribute('aria-pressed', 'false');

    const valueEl = dialog.locator('span.font-mono.select-all');
    await expect(valueEl).not.toHaveText('', { timeout: 5000 });
    const firstValue = ((await valueEl.textContent()) ?? '').trim();
    expect(firstValue.length).toBe(20);

    // Copy feedback should appear after using the copy button.
    await dialog.getByRole('button', { name: 'Copy' }).click();
    await expect(dialog.getByText('Copied!')).toBeVisible({ timeout: 5000 });

    // Regenerate produces a fresh password.
    await dialog.getByRole('button', { name: 'Regenerate' }).click();
    await expect(valueEl).not.toHaveText(firstValue);
    await expect(dialog.getByRole('button', { name: 'Use password' })).toBeVisible();
  });

  test('should customize password generation options', async () => {
    await setupItem(ctx.page, 'PW Gen', 'Options Item');
    const dialog = await openGenerator(ctx.page);

    // Change length via the range slider.
    const slider = dialog.locator('input[type="range"]').first();
    await slider.evaluate((element, value) => {
      const input = element as HTMLInputElement;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }, '32');

    const valueEl = dialog.locator('span.font-mono.select-all');
    await expect
      .poll(async () => ((await valueEl.textContent()) ?? '').trim().length, { timeout: 5000 })
      .toBe(32);

    // Disable lowercase characters via its toggle.
    const lowercaseLabel = dialog.locator('label', { hasText: 'a-z (Lowercase)' });
    await lowercaseLabel.locator('div').first().click();
    await expect
      .poll(async () => /[a-z]/.test(((await valueEl.textContent()) ?? '').trim()), {
        timeout: 5000,
      })
      .toBe(false);

    // Passphrase tab exposes its own controls and word-count output.
    const passphraseTab = dialog.getByRole('button', { name: 'Passphrase', exact: true });
    await passphraseTab.click();
    await expect(passphraseTab).toHaveAttribute('aria-pressed', 'true');
    // Avoid counting the hyphen inside the EFF word "yo-yo" as a separator.
    await dialog.getByLabel('Separator').selectOption('.');

    const passphraseSlider = dialog.locator('input[type="range"]').first();
    await passphraseSlider.evaluate((element, value) => {
      const input = element as HTMLInputElement;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }, '7');

    const passphrase = ((await valueEl.textContent()) ?? '').trim();
    expect(passphrase.split('.').length).toBe(7);
  });

  test('should use generated password in item', async () => {
    await setupItem(ctx.page, 'Generated', 'Generated Login');
    const item = await getItemByTitle(ctx.page, 'Generated Login');
    const dialog = await openGenerator(ctx.page);

    const valueEl = dialog.locator('span.font-mono.select-all');
    await expect(valueEl).not.toHaveText('', { timeout: 5000 });
    const generated = ((await valueEl.textContent()) ?? '').trim();

    await dialog.getByRole('button', { name: 'Use password' }).click();
    await expect(dialog).toBeHidden({ timeout: 5000 });

    const passwordInput = ctx.page.locator('input[placeholder="Enter password"]').first();
    await expect(passwordInput).toHaveValue(generated, { timeout: 5000 });

    await expect
      .poll(
        async () =>
          await ctx.page.evaluate(async (itemId) => {
            const electron = (window as unknown as { electron: PageItemsElectron }).electron;
            const result = await electron.items.getById(itemId);
            return result.data?.password;
          }, item.id),
        { timeout: 5000 },
      )
      .toBe(generated);
  });
});
