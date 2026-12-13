/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

declare global {
  interface Window {
    foldTrack: { rowId: string; offsets: number[] };
  }
}

test(
  "Returning to a thread keeps the reply below a folded prompt in place",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const prompt = Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1} of the long prompt.`).join(
      "\n\n",
    );
    const source = await t3.thread({
      project,
      title: "Long prompt",
      messages: ["Start"],
      model: "bench-heavy",
    });
    const other = await t3.thread({ project, title: "Other thread", messages: ["Other prompt"] });

    await browser.setViewport({ width: 1100, height: 590 });
    await t3.open(source);
    const scroller = ".messages-timeline-scroll";
    await screen.getByRole("button", "Fork from this response").first().waitFor();
    await screen.getByRole("textbox").tap();
    await browser.evaluate((text) => {
      const data = new DataTransfer();
      data.setData("text/plain", text);
      document.activeElement!.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
      );
      return null;
    }, prompt);
    await screen.getByRole("button", "Submit message", { exact: true }).tap();
    await screen.getByRole("button", "Fork from this response").nth(1).waitFor();
    await browser.locator(`[data-sidebar-row$=":${source.threadId}"]`).waitFor();

    const area = await browser.evaluate((selector) => {
      const rect = document.querySelector(selector)!.getBoundingClientRect();
      return { x: rect.left + 8, y: rect.top + 150 };
    }, scroller);
    await browser.mouse.move(area.x, area.y);
    await browser.mouse.down();
    await browser.mouse.up();
    for (let i = 0; i < 7; i++) await browser.keyboard.press("ArrowUp");

    const before = await browser.evaluate((selector) => {
      const viewport = document.querySelector(selector)!;
      const top = viewport.getBoundingClientRect().top;
      const rows = [...viewport.querySelectorAll<HTMLElement>("[data-timeline-row-id]")];
      const prompt = rows.findLastIndex((r) => r.querySelector("[data-user-message-body]"));
      const row = rows[prompt + 1]!;
      window.foldTrack = { rowId: row.dataset.timelineRowId!, offsets: [] };
      console.log("BEFORE", viewport.scrollTop, viewport.scrollHeight, row.dataset.timelineRowKind, row.getBoundingClientRect().top - top);
      return row.getBoundingClientRect().top - top;
    }, scroller);

    const open = async (threadId: string, title: string) => {
      await browser.locator(`[data-sidebar-row$=":${threadId}"]`).waitFor();
      await browser.evaluate((id) => {
        document.querySelector<HTMLElement>(`[data-sidebar-row$=":${id}"]`)!.focus();
        return null;
      }, threadId);
      await browser.keyboard.press("Enter");
      await screen.getByRole("textbox", `Message ${title}`, { exact: true }).waitFor();
    };
    await open(other.threadId, "Other thread");
    await screen.getByText("Other prompt", { exact: true }).first().waitFor();
    await browser.evaluate((selector) => {
      const { rowId, offsets } = window.foldTrack;
      const sample = () => {
        const viewport = document.querySelector(selector);
        const row = viewport?.querySelector<HTMLElement>(`[data-timeline-row-id="${rowId}"]`);
        if (viewport && row) {
          const channel = new MessageChannel();
          channel.port1.onmessage = () => {
            (window as any).painted ??= [];
            (window as any).painted.push([viewport.scrollTop, row.getBoundingClientRect().top - viewport.getBoundingClientRect().top]);
          };
          channel.port2.postMessage(null);
          offsets.push(row.getBoundingClientRect().top - viewport.getBoundingClientRect().top);
          const body = viewport.querySelector<HTMLElement>("[data-user-message-body]");
          (window as any).foldLog ??= [];
          (window as any).foldLog.push([viewport.scrollTop, viewport.scrollHeight, body?.offsetHeight ?? null, viewport.querySelectorAll("[data-user-message-body]").length]);
        }
        if (offsets.length < 40) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
      return null;
    }, scroller);
    await open(source.threadId, "Long prompt");
    const offsets = await browser.evaluate(
      () =>
        new Promise<number[]>((resolve) => {
          const check = () =>
            window.foldTrack.offsets.length >= 40
              ? resolve(window.foldTrack.offsets)
              : requestAnimationFrame(check);
          check();
        }),
    );
    await app.screenshot("reply-after-return");
    console.log("before", before, "offsets", JSON.stringify(offsets));
    console.log("painted", JSON.stringify(await browser.evaluate(() => (window as any).painted.slice(0, 6))));
    console.log("log", JSON.stringify(await browser.evaluate(() => (window as any).foldLog.slice(0, 8))));
    // The reply below the folded prompt must not move while the restored thread settles.
    const settled = offsets.at(-1)!;
    for (const offset of offsets) expect(Math.abs(offset - settled)).toBeLessThan(2);
  },
);
