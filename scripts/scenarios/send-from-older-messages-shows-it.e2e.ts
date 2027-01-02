/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "A message sent while reading older messages comes into view",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const title = "Reading notes";
    const thread = await t3.thread({
      project: await t3.project("demo"),
      title,
      messages: Array.from({ length: 12 }, (_, index) => `${title} note ${index + 1}`),
    });
    await browser.setViewport({ width: 1280, height: 600 });
    await t3.open(thread);
    await screen.getByText(`${title} note 12`, { exact: true }).first().waitFor();

    const scroller = ".messages-timeline-scroll";
    const distanceFromEnd = () =>
      browser.evaluate((selector) => {
        const element = document.querySelector(selector)!;
        return element.scrollHeight - element.clientHeight - element.scrollTop;
      }, scroller);
    const composer = screen.getByRole("textbox", `Message ${title}`, { exact: true });
    await composer.fill("Sent from older messages");
    const area = await browser.evaluate((selector) => {
      const rect = document.querySelector(selector)!.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + 150, height: rect.height };
    }, scroller);
    await browser.mouse.move(area.x, area.y);
    await browser.mouse.wheel(0, -1_000);
    await screen.getByRole("button", /^Scroll to end/).waitFor();
    const before = await distanceFromEnd();
    if (before <= area.height) throw new Error(`Less than one screen from the end: ${before}`);
    await app.screenshot("reading-older-messages");

    await composer.press("Enter");
    await expect.poll(distanceFromEnd).toBeLessThan(4);
    await app.screenshot("after-sending");
  },
);
