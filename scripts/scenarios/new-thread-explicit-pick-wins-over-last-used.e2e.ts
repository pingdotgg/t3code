import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "A permission mode picked in an unsent draft wins over the mode last used in its project",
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
    await screen.getByRole("button", "Permissions: Auto").tap();
    await screen.getByRole("menuitemradio", "Full access").tap();
    await expect(screen.getByRole("button", "Permissions: Full access")).toBeVisible();
    await app.screenshot("explicit-full-access-draft");
    await composer.fill("unsent prompt");
    await screen.getByRole("button", "New thread").tap();
    await expect(screen.getByRole("button", "Permissions: Full access")).toBeVisible();
    await app.screenshot("explicit-full-access-new-thread");
  },
);
