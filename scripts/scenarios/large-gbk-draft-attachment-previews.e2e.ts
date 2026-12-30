/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./dume.ts";

test(
  "A large GBK draft attachment previews the same text as a small one",
  WEB,
  async ({ dume, app, browser, screen }) => {
    await dume.project("demo");
    await dume.open();

    const input = '[data-chat-composer-form] input[type="file"]';
    await browser.locator(input).waitFor({ state: "attached" });
    await browser.evaluate((selector) => {
      const picker = document.querySelector<HTMLInputElement>(selector)!;
      const files = new DataTransfer();
      const header = "Name,Status\n";
      const firstRow = new Uint8Array([0xd6, 0xd0, 0xce, 0xc4]);
      for (const [name, padding] of [
        ["short.csv", ""],
        ["long.csv", `Other,${"x".repeat(180)}\n`.repeat(6000)],
      ] as const) {
        files.items.add(
          new File([header, firstRow, ",Done\n", padding], name, { type: "text/csv" }),
        );
      }
      picker.files = files.files;
      picker.dispatchEvent(new Event("change", { bubbles: true }));
      return null;
    }, input);

    await screen.getByRole("button", /^File attachment, short\.csv,/).tap();
    await screen.getByText("中文", { exact: true }).waitFor();
    await browser.keyboard.press("Escape");

    await screen.getByRole("button", /^File attachment, long\.csv,/).tap();
    const dialog = screen.getByRole("dialog", "long.csv");
    const content = dialog.getByText(
      /^(中文|Failed to execute .*The encoded data was not valid\.)$/,
    );
    await content.waitFor();
    await app.screenshot("large-draft-csv-preview");
    expect(await content.textContent()).toBe("中文");
  },
);
