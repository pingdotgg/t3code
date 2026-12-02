import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Semicolon CSV uses the first nonblank line as the header",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("Inventory", {
      "inventory.csv": "\r\nItem;Quantity\r\nWashers;12\r\nBolts;30\r\nNuts;8\r\n",
    });
    await t3.open();
    await browser
      .locator("[data-draft-project-trigger]")
      .filter({ hasText: "Inventory" })
      .waitFor();
    await browser.keyboard.press("ControlOrMeta+p");
    await screen.getByPlaceholder("Search files…").fill("inventory.csv");
    await screen.getByRole("option", "inventory.csv", { exact: false }).tap();

    const summary = screen.getByText(/\d+ rows · \d+ columns/);
    await summary.waitFor();
    await app.screenshot("inventory-table");
    await expect(summary).toHaveText(/^3 rows · 2 columns/);
    await expect(screen.getByRole("columnheader", "Item", { exact: true })).toBeVisible();
    await expect(screen.getByRole("columnheader", "Quantity", { exact: true })).toBeVisible();
  },
);
