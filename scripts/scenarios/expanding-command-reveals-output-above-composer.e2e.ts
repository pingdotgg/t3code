/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "expanding a command at the bottom of the transcript reveals its output",
  WEB,
  async ({ t3, app, screen, browser }) => {
    await t3.project("demo");
    await browser.setViewport({ width: 1100, height: 620 });
    await t3.open();

    await browser.locator("[data-chat-provider-model-picker-label]").first().tap();
    await screen.getByRole("option", /^Command output , Replay/).tap();
    const composer = screen.getByRole("textbox");
    for (const [index, title] of ["First", "Second", "Third"].entries()) {
      await composer.fill(`${title} command: print the JSON line.`);
      await composer.press("Enter");
      await screen.getByText("The command printed one JSON line.").nth(index).waitFor();
    }
    await screen.getByRole("button", "Worked for", { exact: false }).last().tap();
    const command = screen.getByRole("button", "node -e", { exact: false }).last();
    await command.waitFor();

    const point = await browser.evaluate(async () => {
      const viewport = document.querySelector<HTMLElement>(".messages-timeline-scroll")!;
      const composer = document.querySelector("[data-chat-composer-overlay]")!;
      const header = [...viewport.querySelectorAll<HTMLElement>('[role="button"]')].findLast(
        (button) =>
          (button.getAttribute("aria-label") ?? button.textContent ?? "").includes("node -e"),
      )!;
      const bottom = () =>
        Math.min(composer.getBoundingClientRect().top, viewport.getBoundingClientRect().bottom);
      // Place the command just above the composer, as when scrolling through old work.
      viewport.scrollTop += header.getBoundingClientRect().bottom - bottom() + 2;
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      const rect = header.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      if (bottom() - rect.bottom > 12 || !header.contains(document.elementFromPoint(x, y))) {
        throw new Error("The command header did not settle just above the composer");
      }
      return { x, y, detailsId: header.getAttribute("aria-controls")! };
    });

    await browser.mouse.move(point.x, point.y);
    await browser.mouse.down();
    await browser.mouse.up();
    await screen.getByText('"requestId":"keep-me"', { exact: false }).waitFor();
    await app.screenshot("expanded-command-at-bottom");

    const outputInView = await browser.evaluate((detailsId) => {
      const viewport = document.querySelector(".messages-timeline-scroll")!;
      const composer = document.querySelector("[data-chat-composer-overlay]")!;
      const details = document.getElementById(detailsId)!;
      const walker = document.createTreeWalker(details, NodeFilter.SHOW_TEXT);
      let output = walker.nextNode();
      while (output && !output.textContent?.includes('"requestId":"keep-me"')) {
        output = walker.nextNode();
      }
      if (!output) throw new Error("The command output did not load");
      const range = document.createRange();
      range.setStart(output, output.textContent!.indexOf('"requestId":"keep-me"'));
      const inner = output.parentElement!.closest("pre, .overflow-auto")!.getBoundingClientRect();
      const scroller = viewport.getBoundingClientRect();
      const bottom = Math.min(scroller.bottom, composer.getBoundingClientRect().top);
      return [...range.getClientRects()].some(
        (line) =>
          line.bottom > Math.max(scroller.top, inner.top) &&
          line.top < Math.min(bottom, inner.bottom),
      );
    }, point.detailsId);
    expect(outputInView).toBe(true);
  },
);
