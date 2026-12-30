/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./dume.ts";

// A complete 120×80 single-frame GIF, large enough for the drawing gesture.
const GIF =
  "R0lGODlheABQAPAAAAAAAAAAACH5BAAAAAAALAAAAAB4AFAAAAJxhI+py+0Po5y02ouz3rz7D4biSJbmiabqyrbuC8fyTNf2jef6zvf+DwwKh8Si8YhMKpfMpvMJjUqn1Kr1is1qt9yu9wsOi8fksvmMTqvX7Lb7DY/L5/S6/Y7P6/f8vv8PGCg4SFhoeIiYqLjI2OjYUAAAOw==";

test(
  "Gallery navigation keeps the image open during the first drawing stroke",
  WEB,
  async ({ dume, app, browser, screen }) => {
    await dume.project("Image work");
    await dume.open();

    const input = '[data-chat-composer-form] input[type="file"]';
    await browser.locator(input).waitFor({ state: "attached" });
    await browser.evaluate(
      ({ input, gif }) => {
        const picker = document.querySelector<HTMLInputElement>(input)!;
        const files = new DataTransfer();
        const bytes = Uint8Array.from(atob(gif), (character) => character.charCodeAt(0));
        files.items.add(new File([bytes], "sample.gif", { type: "image/gif" }));
        files.items.add(new File([bytes, new Uint8Array([0])], "other.gif", { type: "image/gif" }));
        picker.files = files.files;
        picker.dispatchEvent(new Event("change", { bubbles: true }));
        return null;
      },
      { input, gif: GIF },
    );

    await screen.getByRole("button", "Preview sample.gif").tap();
    await screen.getByRole("button", "Draw on image").tap();
    const drawing = 'svg[aria-label="Draw on sample.gif"]';
    await browser.locator(drawing).waitFor();
    const point = await browser.evaluate((selector) => {
      const rect = document.querySelector(selector)!.getBoundingClientRect();
      return { x: rect.x + rect.width / 3, y: rect.y + rect.height / 2 };
    }, drawing);
    await browser.mouse.move(point.x, point.y);
    const navigation = ["Previous media", "Next media"].map((label) =>
      screen.getByRole("button", label),
    );
    await browser.mouse.down();
    const enabledAtStrokeStart = await Promise.all(navigation.map((button) => button.isEnabled()));
    await browser.mouse.move(point.x + 20, point.y);
    await browser.locator(`${drawing} path[d]`).first().waitFor({ state: "attached" });
    await browser.keyboard.press("ArrowRight");
    await browser.mouse.up();

    await app.screenshot("first-stroke-during-gallery-navigation");
    const caption = screen.getByText(/^(sample|other)\.gif \([12]\/2\)$/, { exact: true });
    expect(await caption.textContent()).toBe("sample.gif (1/2)");
    expect(enabledAtStrokeStart).toEqual([false, false]);
    await browser.locator(`${drawing} > path[d]`).first().waitFor({ state: "attached" });

    await screen.getByRole("button", "Undo", { exact: true }).tap();
    await browser.mouse.move(point.x, point.y);
    await browser.mouse.down();
    await browser.mouse.up();
    for (const button of navigation) await expect(button).toBeEnabled();
    await browser.keyboard.press("ArrowLeft");
    expect(await caption.textContent()).toBe("other.gif (2/2)");
  },
);
