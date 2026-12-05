import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Project folders save mouse and keyboard thread reordering",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("Document tools");
    const older = await t3.thread({ project, title: "Draft outline", messages: ["First"] });
    const middle = await t3.thread({ project, title: "Review notes", messages: ["Second"] });
    const newer = await t3.thread({ project, title: "Final checks", messages: ["Third"] });
    const other = await t3.project("Release tools");
    const otherOlder = await t3.thread({
      project: other,
      title: "Release notes",
      messages: ["First"],
    });
    const otherNewer = await t3.thread({
      project: other,
      title: "Release plan",
      messages: ["Second"],
    });

    await t3.open(newer);
    const url = await browser.url();
    const rows = browser.locator('[data-testid="sidebar-row-folder"]');
    const row = (thread: { threadId: string }) =>
      browser.locator(`[data-testid="sidebar-row-folder"][data-sidebar-row$="${thread.threadId}"]`);
    const docs = rows.filter({ hasText: /Draft outline|Review notes|Final checks/ });
    const releases = rows.filter({ hasText: /Release notes|Release plan/ });

    const drag = async (from: ReturnType<typeof row>, to: ReturnType<typeof row>) => {
      await from.waitFor();
      await to.waitFor();
      const source = (await from.boundingBox())!;
      const target = (await to.boundingBox())!;
      await browser.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
      await browser.mouse.down();
      await browser.mouse.move(
        source.x + source.width / 2,
        source.y + source.height / 2 + Math.sign(target.y - source.y) * 10,
      );
      await browser.mouse.move(target.x + target.width / 2, target.y + target.height / 2);
      await app.screenshot("during-project-thread-drag");
      await browser.mouse.up();
    };

    // The shell can render rows before it loads permissions for drag operations.
    await expect(row(middle).getByRole("button", "Pin thread")).toBeVisible({ timeout: 60_000 });
    await drag(row(middle), row(older));
    await app.screenshot("after-project-thread-drag");
    await expect(docs.nth(1)).toHaveAttribute("data-sidebar-row", new RegExp(older.threadId));

    await app.open(new URL(url).pathname);
    await expect(docs.nth(1)).toHaveAttribute("data-sidebar-row", new RegExp(older.threadId));

    // Dropping on another folder's row cannot reorder either folder.
    await drag(row(newer), row(otherOlder));
    await expect(docs.first()).toHaveAttribute("data-sidebar-row", new RegExp(newer.threadId));
    await expect(releases.first()).toHaveAttribute(
      "data-sidebar-row",
      new RegExp(otherNewer.threadId),
    );

    await row(older).focus();
    await browser.keyboard.press("Shift+F10");
    const moveUp = screen.getByRole("menuitem", "Move up", { exact: true });
    await moveUp.focus();
    await browser.keyboard.press("Enter");
    await expect(docs.first()).toHaveAttribute("data-sidebar-row", new RegExp(older.threadId));
    await expect(browser).toHaveURL(url);

    await app.open(new URL(url).pathname);
    await expect(docs.first()).toHaveAttribute("data-sidebar-row", new RegExp(older.threadId));
    await expect(releases.first()).toHaveAttribute(
      "data-sidebar-row",
      new RegExp(otherNewer.threadId),
    );
    await app.screenshot("after-keyboard-reorder-and-reopen");

    const source = (await row(newer).boundingBox())!;
    await browser.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
    await browser.mouse.down();
    await browser.mouse.move(source.x + source.width / 2, source.y + source.height / 2 + 10);
    const settleTarget = browser.locator('[data-testid="sidebar-settled-placeholder"]');
    await expect(settleTarget).toBeVisible();
    const target = (await settleTarget.boundingBox())!;
    await browser.mouse.move(target.x + target.width / 2, target.y + target.height / 2);
    await app.screenshot("project-settle-drop-target");
    await browser.mouse.up();
    await expect(row(newer).getByRole("button", "Un-settle thread")).toBeVisible();
    await expect(browser).toHaveURL(url);
  },
);
