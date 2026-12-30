/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./dume.ts";

test(
  "Settings closed on a directly opened thread stays closed through Back and Forward",
  WEB,
  async ({ dume, app, browser, screen }) => {
    const project = await dume.project("demo");
    const first = await dume.thread({ project, title: "First work", messages: ["First start"] });
    const second = await dume.thread({ project, title: "Second work", messages: ["Second start"] });

    await dume.open(first);
    await screen.getByText("First start", { exact: true }).waitFor({ timeout: 30_000 });
    await dume.open(second);
    await screen.getByText("Second start", { exact: true }).waitFor({ timeout: 30_000 });
    const secondPath = await browser.evaluate(() => location.pathname);

    await screen.getByRole("button", "Settings").tap();
    await browser.locator("[role=dialog]").waitFor();
    await browser.keyboard.press("Escape");
    await browser.locator("[role=dialog]").waitFor({ state: "detached" });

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
    await browser.evaluate(
      () =>
        new Promise<null>((resolve) => {
          addEventListener("popstate", () => resolve(null), { once: true });
          history.forward();
        }),
    );
    await expect.poll(() => browser.evaluate(() => location.pathname)).toBe(secondPath);
    await app.screenshot("after-forward-onto-closed-settings");
  },
);
