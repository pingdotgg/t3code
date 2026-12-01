/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Widening the side panel reveals all tabs that fit",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const names = ["architecture", "configuration", "implementation", "troubleshooting"].map(
      (section) => `workspace-${section}-notes.txt`,
    );
    const project = await t3.project("demo", Object.fromEntries(names.map((name) => [name, name])));
    const input = {
      project,
      title: "Workspace notes",
      messages: ["Start"],
    };
    // Replay advertises only its default until discovery publishes the named recordings.
    const thread = await t3.thread({ ...input, model: "default" }).catch((error: unknown) => {
      if (!String(error).includes("Model default is not advertised by provider devReplay.")) {
        throw error;
      }
      return t3.thread(input);
    });
    await browser.setViewport({ width: 1440, height: 900 });
    await t3.open(thread);
    await screen.getByRole("button", "Toggle right panel", { exact: true }).tap();
    await screen.getByRole("button", "Files F", { exact: true }).tap();
    for (const name of names) {
      await browser.evaluate(async (name) => {
        for (let frame = 0; frame < 120; frame++) {
          for (const host of document.querySelectorAll("*")) {
            const row = host.shadowRoot?.querySelector<HTMLElement>(`[data-item-path="${name}"]`);
            if (row && row.getBoundingClientRect().width > 0) {
              row.click();
              return null;
            }
          }
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        }
        throw new Error(`The file browser did not show ${name}`);
      }, name);
      await screen
        .getByRole("button", `Close ${name}`, { exact: true })
        .waitFor({ state: "attached" });
    }
    const arrows = screen.getByRole("group", "Scroll panel tabs");
    await arrows.waitFor();
    const drag = await browser.evaluate(() => {
      const handle = document.querySelector(
        '[data-preview-panel-mode="inline"] > [role="separator"]',
      )!;
      const viewport = document.querySelector(
        '[data-right-panel-tab-list] [data-slot="scroll-area-viewport"]',
      )!;
      const box = handle.getBoundingClientRect();
      const arrows = document.querySelector('[aria-label="Scroll panel tabs"]')!;
      // Leave room for every tab and the add button if the scroll controls disappear.
      const extraWidth =
        viewport.scrollWidth - viewport.clientWidth - arrows.getBoundingClientRect().width + 10;
      return { x: box.left + 2, y: box.top + 175, extraWidth };
    });
    await browser.mouse.move(drag.x, drag.y);
    await browser.mouse.down();
    await browser.mouse.move(drag.x - drag.extraWidth, drag.y);
    await browser.mouse.up();
    await app.screenshot("tabs-after-widening-panel");
    const clipped = await browser.evaluate(() => {
      const viewport = document.querySelector(
        '[data-right-panel-tab-list] [data-slot="scroll-area-viewport"]',
      )!;
      const arrows = document.querySelector('[aria-label="Scroll panel tabs"]');
      const strip = viewport.getBoundingClientRect();
      const availableWidth = strip.width + (arrows?.getBoundingClientRect().width ?? 0);
      if (viewport.scrollWidth > availableWidth + 1) {
        throw new Error("The resize did not leave enough room for the tabs");
      }
      return Array.from(viewport.querySelectorAll("[data-active-tab]")).some((tab) => {
        const box = tab.getBoundingClientRect();
        return box.left < strip.left - 1 || box.right > strip.right + 1;
      });
    });
    expect(clipped).toBe(false);
  },
);
