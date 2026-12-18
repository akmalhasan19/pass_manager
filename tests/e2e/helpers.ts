import { _electron as electron, ElectronApplication, Page } from 'playwright';
import { join, resolve } from 'node:path';
import { rmSync, existsSync, mkdirSync } from 'node:fs';

const PROJECT_ROOT = resolve(join(__dirname, '..', '..'));

/** Root for every per-run Electron userData directory. */
const E2E_USER_DATA_ROOT = join(PROJECT_ROOT, 'test-data', 'e2e-user-data');

export interface E2EContext {
  app: ElectronApplication;
  page: Page;
  /** Absolute userData directory used by this run (isolated per launch). */
  userDataDir: string;
}

export interface LaunchOptions {
  /** Reuse an existing userData directory (e.g. to test persistence across restarts). */
  userDataDir?: string;
  /** Extra argv flags passed to the app (e.g. '--hidden'). */
  extraArgs?: string[];
}

/**
 * Launch the SecurePass Electron app and return the app + page.
 *
 * Each launch gets its own isolated userData directory (`--user-data-dir`),
 * so a run never inherits vaults, settings, or temp/ leftovers from another
 * test or from a developer's real profile.
 */
export async function launchApp(options: LaunchOptions = {}): Promise<E2EContext> {
  const userDataDir = options.userDataDir ?? createFreshUserDataDir();

  const launchEnv: Record<string, string | undefined> = {
    ...process.env,
    NODE_ENV: 'test',
    // Playwright gives the app a piped stdin, which the main process would
    // otherwise treat as a native-messaging host launch. Force the GUI flow.
    SECURE_PASS_FORCE_GUI: '1',
  };
  // Ensure an Electron-hosted parent terminal does not force Electron into Node mode.
  delete launchEnv.ELECTRON_RUN_AS_NODE;

  const electronApp = await electron.launch({
    executablePath: getElectronPath(),
    // Launch the project root (not the main entry file): Electron resolves
    // `app.getAppPath()` to the directory holding package.json, which the main
    // process needs to locate `public/sql-wasm.wasm`.
    args: ['.', `--user-data-dir=${userDataDir}`, ...(options.extraArgs ?? [])],
    cwd: PROJECT_ROOT,
    env: launchEnv as Record<string, string>,
  });

  // Wait for the first window to appear
  const page = await electronApp.firstWindow();
  await page.waitForLoadState('domcontentloaded');

  return { app: electronApp, page, userDataDir };
}

/** Create and return a clean, unique userData directory for a test run. */
function createFreshUserDataDir(): string {
  if (existsSync(E2E_USER_DATA_ROOT)) {
    try {
      rmSync(E2E_USER_DATA_ROOT, { recursive: true, force: true });
    } catch {
      // Directory may be locked by a lingering Electron process.
    }
  }
  const dir = join(
    E2E_USER_DATA_ROOT,
    `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Close the Electron app and clean up.
 */
export async function closeApp(ctx: E2EContext): Promise<void> {
  await ctx.app.close();
}

/**
 * Get the path to the Electron binary based on platform.
 */
function getElectronPath(): string {
  const platform = process.platform;
  const base = join(PROJECT_ROOT, 'node_modules', 'electron', 'dist');

  if (platform === 'win32') return join(base, 'electron.exe');
  if (platform === 'darwin') return join(base, 'Electron.app', 'Contents', 'MacOS', 'Electron');
  return join(base, 'electron');
}

// ==========================================================================
// Common UI interaction helpers
// ==========================================================================

/** Wait for the lock screen to appear (initial app state). */
export async function waitForLockScreen(page: Page): Promise<void> {
  await page.waitForSelector('input[type="password"]', { timeout: 10000 });
}

/** Fill in the master password and submit (setup flow or unlock). */
export async function fillMasterPassword(page: Page, password: string): Promise<void> {
  const input = page.locator('#master-password');
  await input.fill(password);
  const confirm = page.locator('#confirm-password');
  if (await confirm.isVisible().catch(() => false)) {
    await confirm.fill(password);
  }
  await page.locator('button:has-text("Unlock"), button:has-text("Create")').first().click();
}

/** Wait for the main app interface (sidebar visible). */
export async function waitForMainApp(page: Page): Promise<void> {
  await page.waitForSelector('nav, [role="tree"], aside', { timeout: 15000 });
}

/** Search for an item via Quick Find (Cmd/Ctrl+K). */
export async function quickFind(page: Page, query: string): Promise<void> {
  // QuickFind listens for `e.key === 'k'`; lowercase avoids Playwright adding Shift.
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k');
  await page.waitForSelector('input[placeholder*="Search"], input[placeholder*="search"]', {
    timeout: 5000,
  });
  const searchInput = page
    .locator('input[placeholder*="Search"], input[placeholder*="search"]')
    .first();
  await searchInput.fill(query);
}

/** Click a sidebar folder by name. */
export async function clickSidebarFolder(page: Page, folderName: string): Promise<void> {
  await page.locator(`[role="treeitem"]:has-text("${folderName}")`).click();
}

/** Click a button by text. */
export async function clickButton(page: Page, text: string): Promise<void> {
  await page.locator(`button:has-text("${text}")`).first().click();
}

/** Create a folder through the sidebar "New Folder" inline form. */
export async function createFolder(page: Page, name: string): Promise<void> {
  await page.locator('button[aria-label="New Folder"]').click();
  const input = page.locator('input[placeholder="Vault name..."]');
  await input.fill(name);
  await input.press('Enter');
  await page
    .locator(`[role="treeitem"]:has-text("${name}")`)
    .first()
    .waitFor({ state: 'visible', timeout: 5000 });
}

/** Select a folder in the sidebar and wait for its item list to open. */
export async function openFolder(page: Page, name: string): Promise<void> {
  const treeItem = page.locator(`[role="treeitem"]:has-text("${name}")`).first();
  // Creating a folder already selects it; clicking it again would toggle it off.
  if ((await treeItem.getAttribute('aria-selected')) !== 'true') {
    await treeItem.click();
  }
  await page
    .locator('button:has-text("New Item")')
    .first()
    .waitFor({ state: 'visible', timeout: 5000 });
}

/** Create a new item in the currently selected folder and set its title. */
export async function createItem(page: Page, title: string): Promise<void> {
  await page.locator('button:has-text("New Item")').first().click();
  const titleInput = page.locator('input[placeholder="Untitled"]').first();
  const editButton = page.locator('button:has-text("Edit")').first();
  await page
    .locator('input[placeholder="Untitled"], button:has-text("Edit")')
    .first()
    .waitFor({ state: 'visible', timeout: 5000 });
  if (!(await titleInput.isVisible())) {
    await editButton.click();
  }
  await titleInput.waitFor({ state: 'visible', timeout: 5000 });
  await titleInput.fill(title);
  await titleInput.blur();
  await page
    .locator(`button[draggable="true"]:has-text("${title}")`)
    .first()
    .waitFor({ state: 'visible', timeout: 5000 });
}

/** Look up an item's summary fields through the preload IPC bridge. */
export async function getItemByTitle(
  page: Page,
  title: string,
): Promise<{ id: string; folderId: string; isFavorite: boolean; username: string }> {
  return await page.evaluate(async (wantedTitle) => {
    const electron = (
      window as unknown as {
        electron: {
          items: {
            getAll: () => Promise<{
              success: boolean;
              data: Array<{
                id: string;
                title: string;
                folderId: string;
                isFavorite: boolean;
                username: string;
              }>;
            }>;
          };
        };
      }
    ).electron;
    const result = await electron.items.getAll();
    const item = result.data.find((entry) => entry.title === wantedTitle);
    if (!item) {
      throw new Error(`Item not found: ${wantedTitle}`);
    }
    return {
      id: item.id,
      folderId: item.folderId,
      isFavorite: item.isFavorite,
      username: item.username,
    };
  }, title);
}
