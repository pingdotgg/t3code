/// <reference lib="dom" />
import * as NodeCrypto from "node:crypto";
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

const rows = Array.from({ length: 6500 }, (_, index) => `Event ${index + 1} ${"x".repeat(180)}`);
const csv = `Event,Status\n${rows.map((row) => `${row},complete`).join("\n")}`;
// Above the line limit for highlighted source, the log uses the streamed viewer.
const log = `Event 1\n${"x\n".repeat(1_200_000)}Last event`;

test(
  "Streamed previews copy the full file, including when the browser rejects an async write",
  WEB,
  async ({ t3, browser, screen }) => {
    const project = await t3.project("logs", { "events.csv": csv, "events.log": log });
    const thread = await t3.thread({ project, title: "Review events", messages: ["Start"] });
    await t3.open(thread);
    await screen.getByRole("textbox", "Message Review events").waitFor();

    await browser.evaluate(() => {
      const target = document.createElement("textarea");
      target.id = "streamed-paste-target";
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
              new Promise<void>((_, reject) => {
                document.addEventListener(
                  "reject-clipboard-write",
                  () => reject(new DOMException("Clipboard write denied", "NotAllowedError")),
                  { once: true },
                );
              }),
          });
          return null;
        });
      }

      await browser.keyboard.press("ControlOrMeta+a");
      await browser.keyboard.press("ControlOrMeta+c");
      if (name === "events.log") {
        await browser.keyboard.press("ControlOrMeta+c");
        await screen.getByText("Another copy is in progress.").waitFor();
        await browser.evaluate(() => document.dispatchEvent(new Event("reject-clipboard-write")));
        await screen.getByText("File ready to copy. Press Copy again.").waitFor();
        await browser.keyboard.press("ControlOrMeta+c");
      }

      const pasted = async () => {
        await browser.evaluate(() => {
          const target = document.querySelector<HTMLTextAreaElement>("#streamed-paste-target")!;
          target.value = "";
          target.focus();
          return null;
        });
        await browser.keyboard.press("ControlOrMeta+v");
        return browser.evaluate(async () => {
          const text = document.querySelector<HTMLTextAreaElement>("#streamed-paste-target")!.value;
          const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
          return Array.from(new Uint8Array(digest), (byte) =>
            byte.toString(16).padStart(2, "0"),
          ).join("");
        });
      };
      await expect
        .poll(pasted)
        .toBe(NodeCrypto.createHash("sha256").update(contents).digest("hex"));
    }
  },
);
