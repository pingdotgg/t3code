import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "A new thread from the sidebar, keyboard or palette keeps the permission mode last used in its project",
  WEB,
  async ({ t3, app, screen, browser }) => {
    await t3.project("demo", { "README.md": "" });
    await t3.open();

    const composer = screen.getByRole("textbox");
    await screen.getByRole("button", "Permissions: Full access").tap();
    await screen.getByRole("menuitemradio", "Auto").tap();
    await composer.fill("hello");
    await browser.keyboard.press("Enter");

    await screen.getByRole("button", "New thread").tap();
    await expect(screen.getByRole("button", "Permissions: Auto")).toBeVisible();
    await app.screenshot("sidebar-new-thread");
    await composer.fill("second");
    await browser.keyboard.press("Enter");

    await browser.keyboard.press("Control+Shift+O");
    await expect(screen.getByRole("button", "Permissions: Auto")).toBeVisible();
    await app.screenshot("keyboard-new-thread");
    await composer.fill("third");
    await browser.keyboard.press("Enter");

    await browser.keyboard.press("Control+k");
    await screen.getByText("New thread in demo", { exact: true }).tap();
    await expect(screen.getByRole("button", "Permissions: Auto")).toBeVisible();
    await app.screenshot("palette-new-thread");
  },
);
