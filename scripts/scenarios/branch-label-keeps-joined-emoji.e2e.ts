/// <reference lib="dom" />
import { expect } from "e2e";

import { run } from "./shell.ts";
import { runPromise, test, WEB } from "./t3.ts";

test("The branch picker displays a joined emoji whole", WEB, async ({ t3, app, browser }) => {
  const project = await t3.project("Branch labels");
  const branch = "feature/averylongbranchnamewith👩‍💻abcdefghi";
  await runPromise(run("git", ["branch", "-m", branch], { cwd: project }));
  await t3.open("/");

  const label = browser
    .locator(`[data-slot="combobox-trigger"][aria-label^="Branch:"]:visible [title="${branch}"]`)
    .first();
  await label.waitFor();
  await app.screenshot("branch-picker-joined-emoji");
  await expect(
    browser.locator(`[title="${branch}"]:visible > span`).filter({ hasText: "👩‍💻" }).first(),
  ).toBeVisible();
});
