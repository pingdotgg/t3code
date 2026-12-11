/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Chat centers in the space left of the thread details card when it opens",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await browser.setViewport({ width: 1600, height: 900 });
    const project = await t3.project("dashboard");
    const thread = await t3.thread({
      project,
      title: "Weekly signups chart",
      messages: ["Add a weekly signups chart to the dashboard."],
    });
    await t3.open(thread);
    const toggle = screen.getByRole("button", "Toggle thread details panel", { exact: true });
    await toggle.waitFor();
    if ((await toggle.getAttribute("aria-pressed")) === "true") {
      await toggle.tap();
      await screen
        .getByRole("button", { name: "Toggle thread details panel", pressed: false })
        .waitFor();
    }
    await toggle.tap();
    await browser.locator('[data-thread-details-panel="inline"]').waitFor();

    const gapDifference = () =>
      browser.evaluate(() => {
        const canvas = document.querySelector("[data-chat-canvas]")?.getBoundingClientRect();
        const card = document
          .querySelector('[data-thread-details-panel="inline"]')
          ?.getBoundingClientRect();
        const composer = document
          .querySelector('[data-chat-composer-stack="true"]')
          ?.getBoundingClientRect();
        if (!canvas || !card || !composer) return null;
        return Math.abs(composer.left - canvas.left - (card.left - composer.right));
      });
    try {
      await expect
        .poll(gapDifference, {
          message: "the composer has the canvas edge and the card at equal distances",
          timeout: 5_000,
        })
        .toBeLessThanOrEqual(2);
    } finally {
      await app.screenshot("chat-beside-open-details-card");
    }
  },
);
