const fs = require("fs");
for (const f of ["tests/e2e/auth.spec.ts","tests/e2e/generator.spec.ts","tests/e2e/settings.spec.ts"]) {
  let s = fs.readFileSync(f, "utf8");
  s = s.split("ctx.page.locator('#master-password').nth(1)").join("ctx.page.locator('#confirm-password')");
  fs.writeFileSync(f, s);
}
console.log("done");
