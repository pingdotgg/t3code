/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

const csv = [
  "Event,Status",
  ...Array.from({ length: 6500 }, (_, index) => `Event ${index + 1},complete`),
].join("\n");

test(
  "Copying a selected CSV includes rows beyond the visible window",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("logs", { "events.csv": csv });
    const thread = await t3.thread({ project, title: "Review events", messages: ["Start"] });
    await t3.open(thread);
    const composer = screen.getByRole("textbox", "Message Review events");
    await composer.waitFor();

    await browser.keyboard.press("Control+p");
    await screen.getByPlaceholder("Search files…").fill("events.csv");
    await screen.getByRole("option", "events.csv", { exact: false }).tap();
    await browser.locator('[data-preview-row="1"]').filter({ hasText: "Event 1" }).waitFor({
      timeout: 120_000,
    });
    await browser.evaluate(() => {
      document.querySelector("[data-preview-row]")!.closest<HTMLElement>(".overflow-auto")!.focus();
      return null;
    });
    await browser.keyboard.press("ControlOrMeta+a");
    await browser.keyboard.press("ControlOrMeta+c");
    await browser.evaluate(() => {
      // The composer turns large pastes into attachments.
      const target = document.createElement("textarea");
      target.id = "csv-paste-target";
      document.body.append(target);
      target.focus();
      return null;
    });
    await browser.keyboard.press("ControlOrMeta+v");

    await app.screenshot("pasted-csv-selection");
    const pasted = () =>
      browser.evaluate((expected) => {
        const target = document.querySelector<HTMLTextAreaElement>("#csv-paste-target");
        const text = target?.value ?? "";
        if (text === expected) return "includes the last row";
        if (text.includes("Event 1")) return "only includes earlier rows";
        return "no rows pasted";
      }, csv);
    await expect.poll(pasted).toBe("includes the last row");
  },
);
