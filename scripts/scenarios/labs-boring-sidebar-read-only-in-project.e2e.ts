import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "A selected project locks device switches on Labs but not on the Sidebar page",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("demo");
    await t3.open("/settings/labs");

    await screen.getByRole("button", "Project scope: All projects").tap();
    await screen.getByRole("menuitemradio").filter({ hasText: "demo" }).tap();
    await expect(screen.getByRole("button", "Project scope: demo")).toBeVisible();
    await app.screenshot("project-selected");

    // A project cannot override a device preference, so the switch may not offer an edit.
    await expect(browser.locator('[inert] [aria-label="Broadcast mode"]')).toBeVisible();

    // Sidebar holds only device preferences: it offers no project, and its switches stay editable.
    await screen
      .getByRole("navigation", "Settings sections")
      .getByRole("button", "Sidebar", { exact: true })
      .tap();
    await screen.getByRole("switch", "Boring sidebar (group by project)").check();
    await screen.getByRole("switch", "Two-line folder rows").check();
    await app.screenshot("sidebar-after-project-selection");
    await expect(screen.getByRole("button", /^Project scope:/)).toBeHidden();
    await expect(screen.getByRole("switch", "Two-line folder rows")).toBeChecked();
  },
);
