/// <reference lib="dom" />
// The DOM lib types the function this scenario runs in the page.
import { expect } from "e2e";

import { test, WEB } from "./t2.ts";

const MESSAGE = "one\ntwo\n===\n\nalpha\nbeta\n---\n\nafter";

test(
  "A copied multi-line heading pastes back as one heading",
  WEB,
  async ({ t2, app, browser, screen }) => {
    const project = await t2.project("demo");
    const thread = await t2.thread({ project, title: "Headings", messages: [MESSAGE] });
    await t2.open(thread);
    // A message sent through the CLI shows collapsed under its sender.
    await screen.getByRole("button", /^Agent one/).tap();
    await expect(screen.getByText("after")).toBeVisible();

    await browser.evaluate(() => {
      const body = document.querySelector("[data-user-message-body]");
      const first = body?.querySelector("h1");
      const after = body?.querySelector("p");
      if (!first || !after) throw new Error("No rendered headings");
      const range = document.createRange();
      range.setStartBefore(first);
      range.setEndAfter(after);
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
      return null;
    });
    await browser.keyboard.press("ControlOrMeta+C");

    await screen.getByRole("textbox").tap();
    await browser.keyboard.press("ControlOrMeta+V");
    await browser.keyboard.press("Enter");
    await expect(screen.getByText("second fixture turn complete")).toBeVisible();
    await app.screenshot("sent");
    const sent = await browser.evaluate(() =>
      [
        ...(document
          .querySelectorAll("[data-user-message-body]")
          .item(1)
          ?.querySelectorAll("h1, h2, p") ?? []),
      ].map((block) => `${block.tagName} ${(block.textContent ?? "").replace(/\s+/g, " ")}`),
    );
    expect(sent).toEqual(["H1 one two", "H2 alpha beta", "P after"]);
  },
);
