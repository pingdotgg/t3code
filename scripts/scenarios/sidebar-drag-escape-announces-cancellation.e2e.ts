/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./dume.ts";

test(
  "Escape reports the sidebar drag canceled before the mouse is released",
  WEB,
  async ({ dume, app, browser, screen }) => {
    await dume.project("demo");
    await dume.open("/settings/appearance");
    await screen.getByRole("button", "Customize", { exact: true }).tap();
    const dialog = screen.getByRole("dialog", "Sidebar thread rows");
    await dialog.getByRole("button", "Move Thread title", { exact: true }).waitFor();

    const start = await browser.evaluate(async () => {
      const chip = document.querySelector('[aria-label="Move Thread title"]');
      const popup = chip?.closest('[role="dialog"]');
      if (!chip || !popup) throw new Error("Could not locate the title chip");
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      await Promise.allSettled(popup.getAnimations().map((animation) => animation.finished));
      chip.scrollIntoView({ block: "center", behavior: "instant" });
      const rect = chip.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      if (!chip.contains(document.elementFromPoint(x, y))) {
        throw new Error("The title chip is outside the visible editor");
      }
      return { x, y };
    });
    await browser.mouse.move(start.x, start.y);
    await browser.mouse.down();
    try {
      await browser.mouse.move(start.x + 12, start.y);
      await dialog.getByText("Picked up Thread title.", { exact: true }).waitFor();
      await browser.keyboard.press("Tab");
      await browser.evaluate(() => {
        document.querySelector<HTMLElement>('[aria-label="Move Project icon"]')?.focus();
        return null;
      });
      await browser.locator('[data-slot="tooltip-popup"]:has-text("Project icon")').waitFor();
      await browser.evaluate(() => {
        return document.activeElement!.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Escape",
            code: "CapsLock",
            bubbles: true,
            cancelable: true,
          }),
        );
      });

      await app.screenshot("sidebar-layout-after-escape");
      await expect(dialog.getByText("Put Thread title back.", { exact: true })).toBeVisible();
    } finally {
      await browser.mouse.up();
    }
  },
);
