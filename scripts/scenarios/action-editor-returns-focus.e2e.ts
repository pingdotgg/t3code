import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Closing the action editor returns focus to the button that opened it",
  WEB,
  async ({ t3, app, screen, browser }) => {
    const project = await t3.project("demo");
    const thread = await t3.thread({ project, title: "Actions", messages: ["Hello"] });
    const name = screen.getByRole("textbox", "Name");
    const openAndEscape = async (opener: ReturnType<typeof screen.getByRole>) => {
      await opener.focus();
      await browser.keyboard.press("Enter");
      await expect(name).toBeFocused();
      await browser.keyboard.press("Escape");
      await name.waitFor({ state: "detached" });
    };

    await t3.open(thread);
    const toggle = screen.getByRole("button", "Toggle thread details panel", { exact: true });
    await toggle.waitFor();
    if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.tap();
    const panelAdd = screen.getByRole("button", "Add project script");
    await openAndEscape(panelAdd);
    await app.screenshot("thread-panel-after-close");
    await expect(panelAdd).toBeFocused();

    await t3.open("/settings/projects");
    const settingsAdd = screen.getByRole("button", "Add action");
    await openAndEscape(settingsAdd);
    await app.screenshot("settings-after-close");
    await expect(settingsAdd).toBeFocused();
  },
);
