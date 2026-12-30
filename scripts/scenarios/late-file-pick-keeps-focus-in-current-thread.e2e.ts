/// <reference lib="dom" />
import { expect } from "e2e";

import {
  expectHeldImageCompressions,
  finishImageCompression,
  holdImageCompression,
} from "./image-compression-hold.ts";
import { test, WEB } from "./dume.ts";

test(
  "An image chosen in the previous thread leaves focus where it is in the current thread",
  WEB,
  async ({ dume, app, browser, screen }) => {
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
    const project = await dume.project("demo");
    await dume.open();
    await browser.locator("[data-chat-provider-model-picker-label]").first().tap();
    await screen.getByRole("option", /Multi turn/).waitFor();
    await browser.keyboard.press("Escape");
    const source = await dume.thread({
      project,
      title: "Image work",
      messages: ["First thread prompt"],
    });
    await dume.thread({ project, title: "Other work", messages: ["Second thread prompt"] });
    await dume.open(source);

    const input = '[data-chat-composer-form] input[type="file"]';
    await browser.locator(input).waitFor({ state: "attached" });
    await browser.evaluate(async (selector) => {
      const picker = document.querySelector<HTMLInputElement>(selector)!;
      const canvas = new OffscreenCanvas(2200, 20);
      canvas.getContext("2d")!.fillRect(0, 0, canvas.width, canvas.height);
      const files = new DataTransfer();
      files.items.add(
        new File([await canvas.convertToBlob({ type: "image/png" })], "screenshot.png", {
          type: "image/png",
        }),
      );
      picker.files = files.files;
      picker.dispatchEvent(new Event("change", { bubbles: true }));
      return null;
    }, input);
    await expectHeldImageCompressions(browser, 1);

    await screen.getByRole("button", "Other work", { exact: false }).tap();
    await screen.getByText("Second thread prompt", { exact: true }).tap();
    const focusedComposer = browser.locator(
      '[data-chat-composer-form="true"] [contenteditable="true"]:focus',
    );
    await focusedComposer.waitFor({ state: "hidden" });
    await finishImageCompression(browser);

    await app.screenshot("other-thread-after-image-prepares");
    await expect(focusedComposer).toBeHidden();
  },
);
