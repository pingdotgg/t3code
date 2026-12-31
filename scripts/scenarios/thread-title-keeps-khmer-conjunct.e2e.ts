import { expect } from "e2e";

import { test, WEB } from "./dume.ts";

test(
  "An automatic thread title keeps a Khmer conjunct intact",
  WEB,
  async ({ dume, app, screen }) => {
    await dume.project("demo");
    await dume.open();
    const prefix = "a".repeat(47);
    const composer = screen.getByRole("textbox");
    await composer.waitFor({ timeout: 120_000 });
    await composer.fill(`${prefix} ក្ក additional text`);
    await composer.press("Enter");

    const title = screen.getByRole("heading", new RegExp(`^${prefix}`));
    await title.waitFor();
    await app.screenshot("first-message-title");
    expect(await title.textContent()).toBe(`${prefix}...`);
  },
);
