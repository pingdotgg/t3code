/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Dragging a search result to the composer carries only that thread, not the selection",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const seed = (title: string) =>
      t3.thread({ project, title, messages: ["Start"], model: "default" });
    const open = await seed("Open Thread Composer");
    const alpha = await seed("Alpha Target Notes");
    await seed("Bravo Hidden Notes");
    await browser.addInitScript(() => {
      const w = window as unknown as { scenarioDrops: string[][] };
      w.scenarioDrops = [];
      document.addEventListener(
        "t3-thread-context-drop",
        (event) => {
          const detail = (event as CustomEvent<Array<{ threadId: string }>>).detail;
          w.scenarioDrops.push(detail.map((ref) => ref.threadId));
        },
        { capture: true },
      );
    });
    await t3.open(open);
    await browser.keyboard.down("Control");
    for (const title of ["Alpha Target Notes", "Bravo Hidden Notes"]) {
      await browser.locator(`[data-testid="sidebar-row-card"]:has-text("${title}")`).click();
    }
    await browser.keyboard.up("Control");
    await screen.getByRole("combobox", "Search threads").fill("Notes");
    await browser.locator('[role="option"]:has-text("Alpha Target Notes")').waitFor();
    const { from, to } = await browser.evaluate(() => {
      const option = [...document.querySelectorAll('[role="option"]')].find((el) =>
        el.textContent?.includes("Alpha Target Notes"),
      );
      const composer = document.querySelector("[data-thread-context-drop]");
      if (!option || !composer) throw new Error("Could not locate the result or the composer");
      const a = option.getBoundingClientRect();
      const b = composer.getBoundingClientRect();
      return {
        from: { x: a.x + 20, y: a.y + a.height / 2 },
        to: { x: b.x + b.width / 2, y: b.y + b.height / 2 },
      };
    });
    await browser.mouse.move(from.x, from.y);
    await browser.mouse.down();
    for (let step = 1; step <= 12; step++) {
      const t = step / 12;
      await browser.mouse.move(from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t);
    }
    await app.screenshot("search-result-drag-preview");
    await browser.mouse.up();
    await app.screenshot("search-result-dropped");
    const drops = await browser.evaluate(
      () => (window as unknown as { scenarioDrops: string[][] }).scenarioDrops,
    );
    expect(drops).toEqual([[alpha.threadId]]);
  },
);
