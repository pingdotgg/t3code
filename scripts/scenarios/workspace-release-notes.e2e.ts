import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Release notes are available without an open conversation",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("Waypoint");
    await t3.thread({ project, title: "Offline map tiles", messages: ["Check the tile cache"] });
    await t3.open();
    await expect(screen.getByRole("textbox")).toBeVisible({ timeout: 60_000 });
    await app.screenshot("new-thread");
    await t3.open("/projects");
    await expect(screen.getByRole("navigation", "Sections")).toBeVisible({ timeout: 60_000 });
    await app.screenshot("projects");
    const trigger = screen.getByRole("button", "Release notes");
    await trigger.tap();
    await expect(screen.getByRole("searchbox", "Search release notes")).toBeVisible();
    await app.screenshot("release-notes");
    await browser.keyboard.press("Escape");
    await expect(trigger).toBeVisible();
  },
);
