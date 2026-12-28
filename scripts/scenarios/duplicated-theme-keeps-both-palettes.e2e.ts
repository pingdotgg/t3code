import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Duplicating a theme keeps its light and dark palettes",
  WEB,
  async ({ t3, app, screen, browser }) => {
    await t3.project("demo");
    await t3.open("/settings/appearance");

    await screen.getByRole("button", "Duplicate Grove", { exact: true }).tap();
    await browser
      .locator("[data-theme-editor-panel]")
      .getByRole("button", "Create theme", { exact: true })
      .tap();

    await expect(screen.getByRole("button", "Use Grove copy light mode")).toBeVisible();
    await app.screenshot("duplicated-theme-card");
    await expect(screen.getByRole("button", "Use Grove copy dark mode")).toBeVisible();
  },
);
