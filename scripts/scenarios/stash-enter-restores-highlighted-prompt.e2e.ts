import { expect } from "e2e";

import { test, WEB } from "./dume.ts";

test("Enter restores the highlighted saved prompt", WEB, async ({ dume, app, screen, browser }) => {
  await dume.project("demo");
  await dume.open();

  const composer = screen.getByRole("textbox");
  await composer.fill("First saved prompt");
  await composer.press("ControlOrMeta+s");
  await composer.fill("Second saved prompt");
  await composer.press("ControlOrMeta+s");
  await screen.getByRole("button", /Stashed prompts: 2/).tap();

  const second = screen.getByRole("button", "Restore stashed prompt: Second saved prompt");
  await screen.getByRole("button", "Close stash").press("Tab");
  await browser.keyboard.press("ArrowDown");
  await second.hover();
  await browser.locator('[data-highlighted="true"]').getByText("Second saved prompt").waitFor();
  await browser.keyboard.press("Enter");

  await app.screenshot("restored-draft");
  await expect(composer).toHaveText("Second saved prompt");
});
