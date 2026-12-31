import { expect } from "e2e";

import { test, WEB } from "./dume.ts";

test(
  "Branch picker shortcut closes open popups before opening",
  WEB,
  async ({ dume, app, browser, screen }) => {
    await dume.project("demo");
    await dume.open("/");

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
  },
);
