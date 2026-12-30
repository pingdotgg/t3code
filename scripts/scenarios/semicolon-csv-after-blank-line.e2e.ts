import { expect } from "e2e";

import { test, WEB } from "./dume.ts";

test(
  "Semicolon CSV after a blank line uses the first nonblank line as the header",
  WEB,
  async ({ dume, app, browser, screen }) => {
    const project = await dume.project("demo", {
      "inventory.csv": "\r\nItem;Price\r\nBolt;3\r\n",
    });
    const thread = await dume.thread({ project, title: "Check inventory", messages: ["Start"] });
    await dume.open(thread);
    await screen.getByText("fixture turn complete", { exact: false }).waitFor();
    await browser.keyboard.press("Control+p");
    await screen.getByPlaceholder("Search files…").fill("inventory.csv");
    await screen.getByRole("option", "inventory.csv", { exact: false }).tap();

    const bolt = screen.getByText(/^Bolt(?:;3)?$/);
    await bolt.waitFor();
    await app.screenshot("inventory-table");
    await expect(bolt).toHaveText("Bolt");
    await expect(screen.getByRole("columnheader", "Item", { exact: true })).toBeVisible();
    await expect(screen.getByRole("columnheader", "Price", { exact: true })).toBeVisible();
  },
);
