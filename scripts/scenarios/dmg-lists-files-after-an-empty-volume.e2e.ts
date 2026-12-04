// @effect-diagnostics nodeBuiltinImport:off - a scenario that reads one binary fixture.
import * as NodeFS from "node:fs";
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

// A GPT disk with an empty HFS+ volume ahead of demo.dmg's HFS+ volume.
const image = NodeFS.readFileSync(
  new URL("../../apps/web/test/fixtures/disk-images/empty-first-volume.dmg", import.meta.url),
);

test(
  "A disk image preview finds files after an empty HFS+ volume",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("demo", { "installer.dmg": image });
    await t3.open();
    await screen.getByRole("button", "New thread in demo", { exact: true }).tap();
    await browser.keyboard.press("Control+p");
    await screen.getByPlaceholder("Search files…").fill("installer.dmg");
    await screen.getByRole("option", "installer.dmg", { exact: false }).tap();

    try {
      await expect(screen.getByRole("button", "Demo.app", { exact: true })).toBeVisible();
    } finally {
      await app.screenshot("multi-volume-image-contents");
    }
  },
);
