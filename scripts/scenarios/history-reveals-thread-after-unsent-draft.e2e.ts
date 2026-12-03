import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Going back from an unsent draft reveals the reopened thread in the sidebar",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("first-project");
    await t3.project("other-project");
    const thread = await t3.thread({
      project,
      title: "First project conversation",
      messages: ["Resume earlier work"],
    });
    // Newer rows push the reopened thread below the fold once the scope widens.
    for (let index = 1; index <= 12; index += 1) {
      await t3.thread({ project, title: `Later work ${index}`, messages: ["first"] });
    }
    await browser.setViewport({ width: 1280, height: 520 });
    await t3.open(thread);

    const threadRow = screen.getByRole("button", "First project conversation, first-project", {
      exact: true,
    });
    await threadRow.waitFor();
    await screen.getByRole("link", "T3 Code home").click();
    await browser.locator("[data-draft-project-trigger]").waitFor();

    await screen.getByRole("combobox", "Projects", { exact: true }).click();
    await screen.getByRole("option", "other-project", { exact: true }).click();
    await screen.getByRole("combobox", "Projects: other-project").waitFor();
    await threadRow.waitFor({ state: "hidden" });

    await browser.back();
    await screen.getByText("Resume earlier work", { exact: true }).waitFor();
    await app.screenshot("thread-reopened-from-history");
    await expect(threadRow).toBeVisible();
    const rowInsideSidebarViewport = await browser.evaluate(() => {
      const row = Array.from(document.querySelectorAll("[data-sidebar-row]")).find((candidate) =>
        candidate.textContent?.includes("First project conversation"),
      );
      const viewport = row?.closest("[data-slot=scroll-area-viewport]");
      if (row === undefined || viewport == null) return false;
      const rowBox = row.getBoundingClientRect();
      const viewportBox = viewport.getBoundingClientRect();
      return rowBox.top >= viewportBox.top && rowBox.bottom <= viewportBox.bottom;
    });
    expect(rowInsideSidebarViewport).toBe(true);
  },
);
