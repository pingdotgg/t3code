/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

/** How far the visible headline reaches above the conversation pane, in CSS px; 0 when it fits or is hidden. */
const headlineOverhang = () => {
  const trigger = document.querySelector("[data-draft-project-trigger]");
  const headline = trigger?.closest<HTMLElement>(".bottom-full");
  const pane = document.querySelector('[data-chat-composer-overlay="true"]');
  if (!trigger || !headline || !pane) return -1;
  if (getComputedStyle(trigger).visibility === "hidden") return 0;
  return Math.max(0, pane.getBoundingClientRect().top - headline.getBoundingClientRect().top);
};

test(
  "A tall new-thread draft never draws or cuts its headline at the header",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("demo");
    await browser.setViewport({ width: 958, height: 500 });
    await t3.open("/");
    await browser.locator("[data-draft-project-trigger]").waitFor();
    const composer = screen.getByRole("textbox");
    await composer.fill(Array.from({ length: 12 }, (_, index) => `Line ${index + 1}`).join("\n"));
    await browser.evaluate(async () => {
      const canvas = new OffscreenCanvas(800, 500);
      const context = canvas.getContext("2d")!;
      context.fillStyle = "#4a7";
      context.fillRect(0, 0, 800, 500);
      const png = await canvas.convertToBlob({ type: "image/png" });
      await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
      return png.size;
    });
    await browser.keyboard.press("ControlOrMeta+V");
    const image = composer.getByRole("button", "Image attachment", { exact: false });
    await expect(image).toHaveCount(1);
    await expect.poll(() => browser.evaluate(headlineOverhang)).toBe(0);
    await app.screenshot("tall-draft-958x500");

    const draftPath = await browser.evaluate(() => location.pathname);
    await t3.open("/settings/appearance");
    await screen.getByRole("combobox", "Interface font size").click();
    await screen.getByRole("option", /^20/).click();
    await browser.setViewport({ width: 958, height: 582 });
    await t3.open(draftPath);
    await expect(image).toHaveCount(1);
    await expect.poll(() => browser.evaluate(headlineOverhang)).toBe(0);
    await app.screenshot("tall-draft-font-20-958x582");

    await composer.fill("Short again");
    await expect(browser.locator("[data-draft-project-trigger]")).toBeVisible();
  },
);
