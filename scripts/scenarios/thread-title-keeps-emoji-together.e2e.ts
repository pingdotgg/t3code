import { expect } from "e2e";

import { test, WEB } from "./l3.ts";

test("A new thread title does not split a joined emoji", WEB, async ({ l3, app, screen }) => {
  await l3.project("demo");
  await l3.open();

  const prefix = "Please review the changes we made in this module";
  const composer = screen.getByRole("textbox");
  await composer.fill(`${prefix} 👩‍💻 before publishing the release notes`);
  await composer.press("Enter");

  const title = screen.getByRole("heading", new RegExp(`^${prefix}`));
  await title.waitFor();
  await app.screenshot("first-message-title");
  expect(await title.textContent()).toMatch(new RegExp(`^${prefix}(?: 👩‍💻)?\\.\\.\\.$`));
});
