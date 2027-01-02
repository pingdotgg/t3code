/// <reference lib="dom" />
import { expect } from "e2e";

import {
  expectHeldImageCompressions,
  finishImageCompression,
  holdImageCompression,
  pasteWideScreenshot,
} from "./image-compression-hold.ts";
import { test, WEB } from "./t3.ts";

test(
  "A new chat discarded while its pasted image compresses stays discarded and can be restored",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await browser.addInitScript(() => {
      const WorkerConstructor = window.Worker;
      window.Worker = class extends WorkerConstructor {
        constructor(url: string | URL, options?: WorkerOptions) {
          if (String(url).includes("imageCompression.worker")) {
            throw new DOMException("Use main-thread image preparation in this scenario");
          }
          super(url, options);
        }
      };
    });
    await holdImageCompression(browser);
    const project = await t3.project("demo");
    await t3.thread({ project, title: "Other work", messages: ["first"] });
    await t3.open();

    const composer = screen.getByRole("textbox");
    await composer.fill("Half-written prompt");
    await pasteWideScreenshot(browser);
    await expectHeldImageCompressions(browser, 1);
    await screen.getByRole("button", "Other work", { exact: false }).tap();
    const draftRow = screen.getByRole("button", "Half-written prompt", { exact: false });
    await draftRow.hover();
    await screen.getByRole("button", "Discard draft").tap();
    await finishImageCompression(browser);
    await app.screenshot("after-compression");
    await expect(draftRow).toBeHidden();

    await screen.getByRole("button", "undo", { exact: false }).tap();
    await draftRow.tap();
    await app.screenshot("after-undo");
    await expect(composer).toContainText("Half-written prompt");
  },
);
