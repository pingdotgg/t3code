import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Labs' device settings are read-only while a project is selected",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("demo");
    await t3.open("/settings/labs");
    await expect(screen.getByRole("switch", "Broadcast mode")).toBeVisible();

    await screen.getByRole("button", "Project scope: All projects").tap();
    await screen.getByRole("menuitemradio").filter({ hasText: "demo" }).tap();
    await expect(screen.getByRole("button", "Project scope: demo")).toBeVisible();
    await app.screenshot("project-selected");

    // A project cannot override a device preference, so the switch may not offer an edit.
    await expect(browser.locator('[inert] [aria-label="Broadcast mode"]')).toBeVisible();
  },
);
