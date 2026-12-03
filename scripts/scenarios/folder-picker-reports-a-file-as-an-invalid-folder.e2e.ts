import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "The folder picker reports a path through a file as invalid",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo", { "notes.txt": "Project notes" });
    await t3.open();
    await screen.getByTestId("composer-editor").waitFor();
    await browser.keyboard.press("Control+k");
    const palette = screen.getByRole("dialog", "Command palette");
    await palette.getByRole("combobox").fill("> Add project");
    await palette.getByText("Add project", { exact: true }).tap();
    await palette.getByText("Local folder", { exact: true }).tap();
    await palette.getByRole("combobox").fill(`${project}/notes.txt/new-project`);
    try {
      await expect(palette.getByRole("alert")).toBeVisible();
      await expect(palette.getByText("Create & Add", { exact: true })).toHaveCount(0);
    } finally {
      await app.screenshot("folder-picker-with-an-invalid-parent");
    }
  },
);
