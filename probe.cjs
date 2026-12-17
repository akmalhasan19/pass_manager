const { _electron: electron } = require("playwright");
const path = require("node:path");
const fs = require("node:fs");
(async () => {
  const ud = path.join(process.cwd(), "test-data", "e2e-user-data", "probe3");
  fs.rmSync(ud, { recursive: true, force: true });
  fs.mkdirSync(ud, { recursive: true });
  const app = await electron.launch({
    executablePath: path.join(process.cwd(), "node_modules", "electron", "dist", "electron.exe"),
    args: [".", "--user-data-dir=" + ud],
    cwd: process.cwd(),
    env: { ...process.env, NODE_ENV: "test", SECURE_PASS_FORCE_GUI: "1" },
  });
  console.log("APPPATH:", await app.evaluate(({app}) => app.getAppPath()));
  const page = await app.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  await page.waitForSelector("#master-password", { timeout: 15000 });
  await page.fill("#master-password", "E2EProbe!P@ss2024");
  await page.fill("#confirm-password", "E2EProbe!P@ss2024");
  await page.locator("button[type=submit]").click();
  await page.waitForSelector("aside", { timeout: 20000 });
  console.log("MAIN APP OK");
  console.log("SIDEBAR:", (await page.locator("aside").innerText()).replace(/\n/g," | ").slice(0,500));
  await app.close();
})().catch(e => { console.error("ERR", e.message); process.exit(1); });
