/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./dume.ts";

const rows = Array.from({ length: 6500 }, (_, index) => `Event ${index + 1} ${"x".repeat(180)}`);
const csv = `Event,Status\n${rows.map((row) => `${row},complete`).join("\n")}`;
// Above the line limit for highlighted source, the log uses the streamed viewer.
const log = `Event 1\n${"x\n".repeat(1_200_000)}Last event`;

test(
  "Streamed previews copy the full file, including when the browser rejects an async write",
  WEB,
  async ({ dume, app, browser, screen }) => {
    const project = await dume.project("logs", { "events.csv": csv, "events.log": log });
    const thread = await dume.thread({ project, title: "Review events", messages: ["Start"] });
    await dume.open(thread);
    await screen.getByRole("textbox", "Message Review events").waitFor();

    await browser.evaluate(() => {
      const target = document.createElement("textarea");
      target.id = "streamed-paste-target";
      // Hashes the paste without inserting it: laying out a 1.2M-line paste stalls the page.
      target.addEventListener("paste", (event) => {
        event.preventDefault();
        const text = event.clipboardData?.getData("text/plain") ?? "";
        Object.assign(window, {
          pastedDigest: crypto.subtle
            .digest("SHA-256", new TextEncoder().encode(text))
            .then((digest) => Array.from(new Uint8Array(digest)).join(",")),
        });
      });
      document.body.append(target);
      return null;
    });

    for (const [name, contents, row] of [
      ["events.csv", csv, 1],
      ["events.log", log, 0],
    ] as const) {
      await browser.keyboard.press("Control+p");
      await screen.getByPlaceholder("Search files…").fill(name);
      await screen.getByRole("option", name, { exact: false }).tap();
      const selector = `[data-preview-row="${row}"]`;
      await browser.locator(selector).filter({ hasText: "Event 1" }).waitFor();
      await browser.evaluate((selector) => {
        document.querySelector(selector)!.closest<HTMLElement>(".overflow-auto")!.focus();
        return null;
      }, selector);

      if (name === "events.log") {
        await browser.evaluate(() => {
          Object.defineProperty(navigator.clipboard, "write", {
            value: () =>
              Promise.reject(new DOMException("Clipboard write denied", "NotAllowedError")),
          });
          return null;
        });
      }

      await browser.keyboard.press("ControlOrMeta+a");
      await browser.keyboard.press("ControlOrMeta+c");
      if (name === "events.log") {
        await screen.getByText("File ready to copy. Press Copy again.").waitFor();
        await browser.keyboard.press("ControlOrMeta+c");
      }

      const pasted = async () => {
        await browser.evaluate(() => {
          document.querySelector<HTMLTextAreaElement>("#streamed-paste-target")!.focus();
          return null;
        });
        await browser.keyboard.press("ControlOrMeta+v");
        return browser.evaluate(
          () => (window as { pastedDigest?: Promise<string> }).pastedDigest ?? null,
        );
      };
      await app.screenshot(`pasted-${name}`);
      const expected = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(contents));
      await expect.poll(pasted).toBe(Array.from(new Uint8Array(expected)).join(","));
    }
  },
);
