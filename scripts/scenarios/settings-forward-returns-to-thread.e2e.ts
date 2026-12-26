/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Leaving Settings on a directly opened thread returns to it, also after Back and Forward",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const first = await t3.thread({ project, title: "First work", messages: ["First start"] });
    const second = await t3.thread({ project, title: "Second work", messages: ["Second start"] });

    await t3.open(first);
    await screen.getByText("First start", { exact: true }).waitFor({ timeout: 30_000 });
    await t3.open(second);
    await screen.getByText("Second start", { exact: true }).waitFor({ timeout: 30_000 });
    const secondPath = await browser.evaluate(() => location.pathname);

    await screen.getByRole("button", "Settings").tap();
    const settings = screen.getByRole("navigation", "Settings sections");
    await settings.waitFor();
    await browser.keyboard.press("Escape");
    await settings.waitFor({ state: "detached" });
    await expect.poll(() => browser.evaluate(() => location.pathname)).toBe(secondPath);

    await browser.evaluate(() => {
      history.back();
      return null;
    });
    await screen.getByText("First start", { exact: true }).waitFor({ timeout: 30_000 });
    await browser.evaluate(() => {
      history.forward();
      return null;
    });
    await screen.getByText("Second start", { exact: true }).waitFor({ timeout: 30_000 });
    // Settings is a page of its own, so Forward may show it again. Leaving it must still work.
    await browser.evaluate(() => {
      history.forward();
      return null;
    });
    await settings.waitFor();
    await browser.keyboard.press("Escape");
    await settings.waitFor({ state: "detached" });
    await app.screenshot("after-leaving-settings-reached-by-forward");
    await expect.poll(() => browser.evaluate(() => location.pathname)).toBe(secondPath);
  },
);
