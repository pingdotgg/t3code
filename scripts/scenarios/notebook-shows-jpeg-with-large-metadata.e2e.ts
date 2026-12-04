/// <reference lib="dom" />
import { expect } from "e2e";
import sharp from "sharp";

import { test, WEB } from "./t3.ts";

test(
  "A saved notebook shows a JPEG with a large metadata header",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const photo = await sharp({
      create: { width: 120, height: 80, channels: 3, background: "#df1433" },
    })
      .jpeg()
      .toBuffer();
    // Five JPEG comment segments put the frame header beyond 256 KiB without changing the pixels.
    const comment = Buffer.alloc(60_004, 0x20);
    comment.writeUInt16BE(0xfffe);
    comment.writeUInt16BE(comment.length - 2, 2);
    const jpeg = Buffer.concat([
      photo.subarray(0, 2),
      ...Array.from({ length: 5 }, () => comment),
      photo.subarray(2),
    ]);
    const notebook = {
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {},
      cells: [
        {
          id: "camera",
          cell_type: "code",
          source: ["display(sample_photo)"],
          metadata: {},
          execution_count: 1,
          outputs: [
            {
              output_type: "display_data",
              metadata: {},
              data: { "image/jpeg": jpeg.toString("base64"), "text/plain": "Sample photo" },
            },
          ],
        },
      ],
    };

    await t3.project("demo", { "camera.ipynb": JSON.stringify(notebook) });
    await t3.open();
    await screen.getByRole("button", "New thread in demo", { exact: true }).tap();
    await browser.keyboard.press("Control+p");
    await screen.getByPlaceholder("Search files…").fill("camera.ipynb");
    await screen.getByRole("option", "camera.ipynb", { exact: false }).tap();
    const cell = screen.getByRole("region", "Cell 1");
    await cell.waitFor({ timeout: 120_000 });
    const output = () =>
      browser.evaluate(() => {
        const cell = document.querySelector('section[aria-label="Cell 1"]');
        const alternate = cell?.querySelector("pre")?.textContent?.trim();
        const picture = cell?.querySelector("img");
        return alternate ?? (picture?.complete ? picture.naturalWidth : null);
      });
    try {
      await expect.poll(async () => (await output()) !== null).toBe(true);
      expect(await output()).toBe(120);
    } finally {
      await app.screenshot("saved-notebook-photo");
    }
  },
);
