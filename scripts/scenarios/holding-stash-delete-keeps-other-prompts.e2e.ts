import { expect } from "e2e";

import { test, WEB } from "./dume.ts";

test(
  "holding the stash delete shortcut removes only one prompt",
  WEB,
  async ({ dume, app, screen, browser }) => {
    await dume.project("demo");
    await dume.open();

    const composer = screen.getByRole("textbox");
    await composer.fill("Keep this prompt");
    await composer.press("ControlOrMeta+s");
    await composer.fill("Delete this prompt");
    await composer.press("ControlOrMeta+s");
    await screen.getByRole("button", /Stashed prompts: 2/).tap();
    const deletePrompt = screen.getByRole("button", "Restore stashed prompt: Delete this prompt");
    await deletePrompt.waitFor();

    await browser.keyboard.down("Control");
    await browser.keyboard.down("Backspace");
    await deletePrompt.waitFor({ state: "hidden" });
    // A second keydown with the key still down has the browser's auto-repeat flag.
    await browser.keyboard.down("Backspace");
    await browser.keyboard.up("Backspace");
    await browser.keyboard.up("Control");

    await app.screenshot("after-holding-delete");
    await expect(screen.getByRole("button", /Stashed prompts: 1/)).toBeVisible();

    await composer.press("Escape");
    await composer.fill("Keep this draft");
    await screen.getByRole("button", /Stashed prompts: 1/).tap();
    await composer.press("End");
    const remainingPrompt = screen.getByRole("button", "Restore stashed prompt: Keep this prompt");
    await browser.keyboard.down("Control");
    await browser.keyboard.down("Backspace");
    await remainingPrompt.waitFor({ state: "hidden" });
    await screen.getByRole("button", "Close stash").waitFor({ state: "hidden" });
    await browser.keyboard.down("Backspace");
    await browser.keyboard.up("Backspace");
    await browser.keyboard.up("Control");

    await expect(composer).toHaveText("Keep this draft");
  },
);
