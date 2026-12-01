/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Closing an empty right panel sheet turns off its Files shortcut",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await browser.setViewport({ width: 900, height: 900 });
    await t3.open("/settings/appearance#panel-animations");
    await screen.getByRole("slider", "Panel animation duration").press("End");
    await screen.getByText("400 ms", { exact: true }).waitFor();

    const project = await t3.project("demo");
    const thread = await t3.thread({
      project,
      title: "Empty sheet shortcuts",
      messages: ["Start"],
    });
    await t3.open(thread);

    await browser.locator('[data-panel-animations="true"]').waitFor({ state: "attached" });
    const toggle = screen.getByRole("button", "Toggle right panel", { exact: true });
    await toggle.tap();
    await screen.getByRole("button", "Files F", { exact: true }).waitFor();
    await browser.evaluate(async () => {
      const sheet = document.querySelector('[data-preview-panel-mode="sheet"]');
      const close = sheet?.querySelector<HTMLButtonElement>("[data-right-panel-toggle]");
      if (!close) throw new Error("The right panel sheet is missing its toggle");
      close.click();
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      if (
        !sheet?.closest('[data-slot="sheet-popup"][data-ending-style]') ||
        !sheet.querySelector("[data-workspace-focus-default]")
      ) {
        throw new Error("The sheet launcher was not in its closing transition");
      }
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", { key: "f", code: "KeyF", bubbles: true, cancelable: true }),
      );
      return null;
    });

    await app.screenshot("sheet-after-close-and-files-shortcut");
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
  },
);
