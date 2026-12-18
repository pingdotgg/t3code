/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Scroll to end in one conversation keeps the next conversation's reading position",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const seed = (title: string) =>
      t3.thread({
        project,
        title,
        messages: Array.from({ length: 8 }, (_, index) => `${title} note ${index + 1}`),
      });
    const incoming = await seed("Reading notes");
    const outgoing = await seed("Other notes");

    await browser.emulateMedia({ reducedMotion: "reduce" });
    await browser.setViewport({ width: 1280, height: 600 });
    await t3.open(incoming);
    const end = screen.getByRole("button", /^Scroll to end/);
    const scroller = ".messages-timeline-scroll:not([inert] *)";
    const scrollUp = async () => {
      const area = await browser.evaluate((selector) => {
        const rect = document.querySelector(selector)!.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + 150 };
      }, scroller);
      await browser.mouse.move(area.x, area.y);
      await browser.mouse.wheel(0, -900);
      await end.waitFor();
    };
    const open = async (threadId: string, title: string) => {
      await browser.locator(`[data-sidebar-row$=":${threadId}"]`).click();
      await screen.getByRole("textbox", `Message ${title}`, { exact: true }).waitFor();
    };

    await screen.getByText("Reading notes note 8", { exact: true }).first().waitFor();
    await scrollUp();
    await open(outgoing.threadId, "Other notes");
    await screen.getByText("Other notes note 8", { exact: true }).first().waitFor();
    await scrollUp();

    await browser.evaluate(() => {
      const button = document.querySelector<HTMLButtonElement>(
        "[data-scroll-to-end]:not([inert] *)",
      )!;
      const requestFrame = window.requestAnimationFrame;
      const cancelFrame = window.cancelAnimationFrame;
      const held = new Map<number, FrameRequestCallback>();
      let nextId = -1;
      window.requestAnimationFrame = (callback) => {
        const id = nextId--;
        held.set(id, callback);
        return id;
      };
      window.cancelAnimationFrame = (id) => {
        if (id < 0) held.delete(id);
        else cancelFrame.call(window, id);
      };
      try {
        button.click();
      } finally {
        window.requestAnimationFrame = requestFrame;
      }
      document.addEventListener(
        "release-scroll-to-end",
        () => {
          window.cancelAnimationFrame = cancelFrame;
          for (const callback of held.values()) window.requestAnimationFrame(callback);
        },
        { once: true },
      );
      return null;
    });
    await open(incoming.threadId, "Reading notes");
    await screen.getByText("Reading notes note 1", { exact: true }).first().waitFor();
    await end.waitFor();
    const distanceFromEnd = () =>
      browser.evaluate((selector) => {
        const element = document.querySelector(selector)!;
        return element.scrollHeight - element.clientHeight - element.scrollTop;
      }, scroller);
    const restored = await distanceFromEnd();
    if (restored < 100) throw new Error("The reading position was not restored");
    await browser.evaluate(() => {
      document.dispatchEvent(new Event("release-scroll-to-end"));
      return new Promise<null>((resolve) => {
        requestAnimationFrame(() =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve(null))),
        );
      });
    });

    await app.screenshot("reading-position-after-outgoing-scroll");
    const distance = await distanceFromEnd();
    expect(distance).toBeGreaterThan(100);
    expect(Math.abs(distance - restored)).toBeLessThan(4);
  },
);
