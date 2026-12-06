import { expect } from "e2e";

import { test, WEB } from "./l3.ts";

test(
  "An automatic thread title keeps a Khmer conjunct intact",
  WEB,
  async ({ l3, app, screen }) => {
    await l3.project("demo");
    await l3.open();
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
