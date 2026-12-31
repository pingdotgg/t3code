/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./dume.ts";

test(
  "Escape cancels a sidebar thread drag without leaving Pull Requests",
  WEB,
  async ({ dume, app, browser, screen }) => {
    const project = await dume.project("demo");
    await dume.open();
    await browser.locator("[data-chat-provider-model-picker-label]").first().tap();
    await screen.getByRole("option", /Multi turn/).waitFor();
    await browser.keyboard.press("Escape");
    const thread = await dume.thread({ project, title: "Release checklist", messages: ["Start"] });
    await dume.open("/pull-requests");
    const row = `[data-sidebar-row$=":${thread.threadId}"]`;
    await browser.locator(row).waitFor();
    const start = await browser.evaluate((selector) => {
      const rect = document.querySelector(selector)?.getBoundingClientRect();
      if (!rect) throw new Error("Missing sidebar row");
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }, row);
    await browser.mouse.move(start.x, start.y);
    await browser.mouse.down();
    try {
      await browser.mouse.move(start.x + 450, start.y);
      const ghost = browser.locator('body > div[aria-hidden="true"]:has-text("Release checklist")');
      await ghost.waitFor();
      await browser.keyboard.press("Escape");
      await ghost.waitFor({ state: "hidden" });
      await app.screenshot("pull-requests-after-cancelling-drag");
      expect(await browser.evaluate(() => location.pathname === "/pull-requests")).toBe(true);
    } finally {
      await browser.mouse.up();
    }
  },
);
