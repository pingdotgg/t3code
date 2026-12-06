import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Focus thread search opens the collapsed sidebar and focuses its search field",
  WEB,
  async ({ t3, app, screen, browser }) => {
    const project = await t3.project("demo");
    const thread = await t3.thread({ project, title: "Find this thread", messages: ["first"] });
    await t3.open(thread);
    const search = screen.getByRole("combobox", "Search threads");
    await expect(search).toBeVisible();

    await browser.keyboard.press("ControlOrMeta+b");
    await expect(screen.getByRole("button", "Show sidebar")).toBeVisible();
    await browser.keyboard.press("ControlOrMeta+k");
    const palette = screen.getByRole("dialog", "Command palette");
    await palette.getByRole("combobox").fill("> Focus thread search");
    await palette.getByText("Focus thread search", { exact: true }).tap();

    await expect(search).toBeFocused();
    await browser.keyboard.type("Find this");
    await expect(search).toHaveValue("Find this");
    await app.screenshot("thread-search-focused");

    await t3.open("/settings/keybindings");
    await screen.getByRole("button", "Add keybinding").tap();
    await screen.getByLabel("Search", { exact: true }).fill("focus thread search");
    await screen.getByRole("option", "Focus thread search", { exact: true }).tap();
    await screen.getByRole("textbox", "Keybinding for Focus thread search").press("F8");
    await screen.getByRole("button", "Save", { exact: true }).tap();
    await screen.getByRole("button", "Edit shortcut for Focus thread search: F8").waitFor();

    await t3.open(thread);
    await screen.getByTestId("composer-editor").focus();
    await browser.keyboard.press("F8");
    await expect(search).toBeFocused();
  },
);
