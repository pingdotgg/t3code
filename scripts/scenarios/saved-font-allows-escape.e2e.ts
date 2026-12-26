import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Escape leaves settings after a padded font name saves",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.open("/settings/appearance");

    const font = screen.getByRole("textbox", "Interface font family");
    await font.fill("  monospace  ");
    await screen.getByRole("button", "Reset interface font to default").waitFor();
    // The first Escape leaves the field, the next one leaves the page.
    await browser.keyboard.press("Escape");
    await browser.keyboard.press("Escape");

    await app.screenshot("after-escape-from-saved-font");
    await expect(font).toBeHidden();
  },
);
