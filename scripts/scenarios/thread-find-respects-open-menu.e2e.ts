import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Thread actions keep focus when the find shortcut is pressed",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("keyboard");
    await t3.open();
    await browser.locator("[data-chat-provider-model-picker-label]").first().tap();
    await screen.getByRole("option", /Multi turn/).waitFor();
    await browser.keyboard.press("Escape");

    const thread = await t3.thread({ project, title: "Shortcut check", messages: ["Start"] });
    await t3.open(thread);

    await screen.getByRole("button", "Thread actions for Shortcut check").tap();
    const menuItem = screen.getByRole("menuitem", "Find in thread", { exact: true });
    const find = screen.getByRole("searchbox", "Find in thread", { exact: true });
    await menuItem.waitFor();

    await browser.keyboard.press("ControlOrMeta+f");
    await app.screenshot("find-key-with-thread-actions-open");
    await expect(find).toHaveCount(0);
    await expect(menuItem).toBeVisible();

    await browser.keyboard.press("Escape");
    await menuItem.waitFor({ state: "hidden" });
    await browser.keyboard.press("ControlOrMeta+f");
    await expect(find).toBeFocused();
  },
);
