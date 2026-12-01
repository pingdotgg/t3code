/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Closing an empty side panel turns off its Files shortcut",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await browser.setViewport({ width: 1440, height: 900 });
    await t3.open("/settings/appearance#panel-animations");
    await screen.getByRole("slider", "Panel animation duration").press("End");
    await screen.getByText("400 ms", { exact: true }).waitFor();

    const project = await t3.project("demo");
    const thread = await t3.thread({
      project,
      title: "Empty panel shortcuts",
      messages: ["Start"],
    });
    await t3.open(thread);

    await browser.locator('[data-panel-animations="true"]').waitFor({ state: "attached" });
    const toggle = screen.getByRole("button", "Toggle right panel", { exact: true });
    await toggle.tap();
    await screen.getByRole("button", "Files F", { exact: true }).waitFor();
    await browser.evaluate(async () => {
      const toggle = document.querySelector<HTMLButtonElement>("[data-right-panel-toggle]")!;
      toggle.focus();
      toggle.click();
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const panel = document.querySelector('[data-preview-panel-mode="inline"][inert]');
      if (!panel?.querySelector("[data-workspace-focus-default]")) {
        throw new Error("The panel was not in its closing transition");
      }
      toggle.dispatchEvent(
        new KeyboardEvent("keydown", { key: "f", code: "KeyF", bubbles: true, cancelable: true }),
      );
      return null;
    });

    await app.screenshot("panel-after-close-and-files-shortcut");
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
  },
);
