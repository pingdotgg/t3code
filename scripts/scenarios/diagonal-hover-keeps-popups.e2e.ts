/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./dume.ts";

interface Point {
  readonly x: number;
  readonly y: number;
}

const centre = (box: { x: number; y: number; width: number; height: number }): Point => ({
  x: box.x + box.width / 2,
  y: box.y + box.height / 2,
});

// `mouse.move` jumps straight to its target and takes tens of milliseconds a call, which the
// safe polygon reads as a resting pointer. Queue the steps together so they arrive like a real glide.
async function glide(
  mouse: { move(x: number, y: number): Promise<unknown> },
  from: Point,
  to: Point,
  count: number,
) {
  await Promise.all(
    Array.from({ length: count }, (_, step) =>
      mouse.move(
        from.x + ((to.x - from.x) * (step + 1)) / count,
        from.y + ((to.y - from.y) * (step + 1)) / count,
      ),
    ),
  );
}

test(
  "Hover cards and context submenus stay open when the pointer moves diagonally",
  WEB,
  async ({ dume, app, browser }) => {
    const project = await dume.project("demo");
    await dume.thread({ project, title: "Alpha", messages: ["a"] });
    await dume.thread({ project, title: "Bravo", messages: ["b"] });
    const charlie = await dume.thread({ project, title: "Charlie", messages: ["c"] });
    await dume.open(charlie);

    const rowSelector = `[data-sidebar-row$=":${charlie.threadId}"]`;
    const row = browser.locator(rowSelector);
    await row.waitFor();
    const rowCentre = centre((await row.boundingBox())!);
    await browser.mouse.move(rowCentre.x, rowCentre.y);
    const card = browser.locator('[data-slot="tooltip-popup"]:has-text("Charlie")');
    await card.waitFor();
    const cardBox = (await card.boundingBox())!;
    // The straight line to the card's lower left leaves the row through Bravo, the row below.
    await glide(
      browser.mouse,
      rowCentre,
      { x: cardBox.x + 30, y: cardBox.y + cardBox.height - 8 },
      30,
    );
    await app.screenshot("hover-card-after-diagonal");
    await expect(card).toBeVisible();

    await browser.mouse.move(700, 600);
    await browser.evaluate((selector) => {
      const element = document.querySelector(selector)!;
      const bounds = element.getBoundingClientRect();
      element.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          button: 2,
          clientX: bounds.x + 40,
          clientY: bounds.y + 20,
        }),
      );
      return null;
    }, rowSelector);
    const snooze = browser.locator('[data-context-menu="true"] button:has-text("Snooze")');
    await snooze.waitFor();
    const snoozeCentre = centre((await snooze.boundingBox())!);
    await browser.mouse.move(snoozeCentre.x, snoozeCentre.y);
    const submenu = browser.locator('[data-context-menu="true"][data-level="1"]');
    await submenu.waitFor();
    const custom = browser.locator(
      '[data-context-menu="true"][data-level="1"] button:has-text("Custom")',
    );
    // The straight line to Custom crosses Rename and the items below Snooze.
    await glide(browser.mouse, snoozeCentre, centre((await custom.boundingBox())!), 40);
    await app.screenshot("submenu-after-diagonal");
    await expect(submenu).toBeVisible();
  },
);
