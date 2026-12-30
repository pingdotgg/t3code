/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./dume.ts";

test(
  "Typing after Quote in a line comment on a file opened in the chat lands in the message box",
  WEB,
  async ({ dume, app, browser, screen }) => {
    const project = await dume.project("demo", {
      "src/sample.ts": "const alpha = 1;\nconst beta = 2;\nconst gamma = 3;\n",
    });
    const thread = await dume.thread({
      project,
      title: "Sample",
      messages: ["See [sample.ts](./src/sample.ts)."],
    });
    await dume.open(thread);
    // A message sent through the CLI shows collapsed under its sender.
    await screen.getByRole("button", /^Agent See/).tap();
    await screen
      .getByRole("link", /^sample\.ts/)
      .first()
      .tap();

    // The file viewer puts its line numbers in a shadow root.
    const lineNumber = () =>
      browser.evaluate(() => {
        const box = document
          .querySelector('[role="dialog"] diffs-container')
          ?.shadowRoot?.querySelector('[data-column-number="2"]')
          ?.getBoundingClientRect();
        return box?.width && box.height
          ? { x: box.x + box.width / 2, y: box.y + box.height / 2 }
          : null;
      });
    await expect.poll(lineNumber).not.toBeNull();
    const line = await lineNumber();
    if (!line) throw new Error("The line number must be visible");
    await browser.mouse.move(line.x, line.y);
    await browser.mouse.down();
    await browser.mouse.up();
    await browser.locator('textarea[aria-label^="Comment on lines"]').waitFor();
    await app.screenshot("comment-open");

    await screen.getByRole("button", "Quote", { exact: true }).tap();
    await expect
      .poll(() => browser.evaluate(() => document.querySelectorAll('[role="dialog"]').length))
      .toBe(0);
    await browser.keyboard.type("explain this");
    await app.screenshot("typed-after-quote");
    await expect
      .poll(() => screen.getByTestId("composer-editor").textContent())
      .toContain("explain this");
  },
);
