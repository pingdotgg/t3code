import { expect } from "e2e";

import { run } from "./shell.ts";
import { runPromise, test, WEB } from "./t3.ts";

test(
  "Branch picker shortcut closes open popups before opening",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    await runPromise(run("git", ["branch", "feature/demo"], { cwd: project }));
    await t3.open("/");

    const branchTrigger = browser
      .locator('[data-slot="combobox-trigger"][aria-label^="Branch:"]:visible')
      .first();
    await branchTrigger.waitFor();
    await expect(branchTrigger).toBeEnabled();

    await screen.getByRole("button", /^Permissions: /).click();
    const menuPopup = browser.locator('[data-slot="menu-popup"]');
    await menuPopup.waitFor();

    await browser.keyboard.press("ControlOrMeta+Shift+G");
    const branchSearch = browser.locator('input[placeholder="Search refs..."]');
    await branchSearch.waitFor();

    await app.screenshot("after-branch-shortcut");
    await expect(menuPopup).toHaveCount(0);
    await expect(branchSearch).toBeFocused();

    await browser.keyboard.type("feat");
    await expect(branchSearch).toHaveValue("feat");
    await browser.keyboard.press("ControlOrMeta+Shift+G");
    await expect(branchSearch).toBeFocused();
    await expect(branchSearch).toHaveValue("feat");

    await browser.keyboard.press("ControlOrMeta+Shift+X");
    const openSelectPopup = browser.locator('[data-slot="select-popup"][data-open]');
    await openSelectPopup.waitFor();
    await browser.keyboard.press("ControlOrMeta+Shift+G");
    await expect(openSelectPopup).toHaveCount(0);
    await expect(branchSearch).toBeFocused();

    await browser.keyboard.press("ControlOrMeta+Shift+M");
    const modelSearch = browser.locator('input[placeholder="Search models..."]');
    await modelSearch.waitFor();
    await browser.keyboard.press("ControlOrMeta+Shift+G");
    await expect(modelSearch).toHaveCount(0);
    await expect(branchSearch).toBeFocused();

    await browser
      .locator(
        '[data-thread-panel-run-context] [data-slot="combobox-trigger"][aria-label^="Branch:"]',
      )
      .click();
    await expect(branchSearch).toHaveCount(1);
    await browser.keyboard.press("ControlOrMeta+Shift+G");
    await expect(branchSearch).toHaveCount(1);
    await expect(branchSearch).toBeFocused();
  },
);
