/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "A large GBK text preview preserves characters after its first megabyte",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const projectText = Buffer.concat([
      Buffer.from(`Build record ${"x".repeat(420)}\n`.repeat(2_500)),
      Buffer.from("Final status: "),
      Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), // 中文 in GBK
      Buffer.from("\n"),
    ]);
    await t3.project("demo", { "report.txt": projectText });
    await t3.open();
    await screen.getByRole("button", "New thread in demo", { exact: true }).tap();
    await browser.keyboard.press("Control+p");
    await screen.getByPlaceholder("Search files…").fill("report.txt");
    await screen.getByRole("option", "report.txt", { exact: false }).tap();
    await browser.locator(".file-preview-virtualizer").waitFor({ state: "attached" });

    const finalLine = () =>
      browser.evaluate(() => {
        const scroller = document.querySelector<HTMLElement>(".file-preview-virtualizer");
        if (!scroller) return null;
        // Move to the end again if the preview grew while downloading.
        scroller.scrollTop = scroller.scrollHeight;
        for (const host of scroller.querySelectorAll("diffs-container")) {
          for (const line of host.shadowRoot?.querySelectorAll("[data-line]") ?? []) {
            const text = line.textContent?.trim();
            if (text?.startsWith("Final status: ")) return text;
          }
        }
        return null;
      });
    await expect.poll(async () => (await finalLine()) !== null).toBe(true);
    await app.screenshot("last-line-of-the-large-text-preview");
    expect(await finalLine()).toBe("Final status: 中文");
  },
);
