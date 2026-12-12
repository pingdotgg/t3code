/// <reference lib="dom" />
import { expect } from "e2e";
import { test, WEB } from "./t3.ts";

test(
  "A user passage keeps its source through annotation and jump back",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("field-notes");
    const thread = await t3.thread({
      project,
      title: "Launch checklist",
      messages: ["Keep the **release notes** short. Include a rollback plan before launch."],
      model: "todo-list",
    });
    await t3.open(thread);
    await screen.getByRole("button", /^Agent Keep/).tap({ timeout: 120_000 });
    await expect(screen.getByText("release notes", { exact: true })).toBeVisible();
    const bounds = await browser.evaluate(() => {
      const title = document.querySelector('[data-citation-kind="user"] strong')!;
      title.scrollIntoView({ block: "center" });
      const { left, right, top, height } = title.getBoundingClientRect();
      return { left, right, y: top + height / 2 };
    });
    await browser.mouse.move(bounds.left + 1, bounds.y);
    await browser.mouse.down();
    await browser.mouse.move(bounds.right - 1, bounds.y);
    await browser.mouse.up();
    const cite = screen.getByRole("button", "Cite selection");
    await expect(cite).toBeVisible();
    await app.screenshot("select-user-passage");
    await cite.tap();
    const comment = screen.getByRole("textbox", "Comment on selected text");
    await expect(comment).toBeVisible();
    await screen.getByRole("button", "Save", { exact: true }).tap();
    await screen.getByRole("button", "Add comment to citation").tap();
    await comment.fill("Make this a checklist");
    await app.screenshot("add-comment");
    await screen.getByRole("button", "Save", { exact: true }).tap();
    const link = screen.getByRole("link", /View User message: Make this a checklist/);
    await link.hover();
    await expect(screen.getByText("User message", { exact: true })).toBeVisible();
    await app.screenshot("source-window");
    await link.tap();
    await expect
      .poll(() =>
        browser.evaluate(() => {
          const source = document.querySelector(
            '[data-citation-kind="user"][data-citation-highlighted]',
          );
          const highlight = CSS.highlights.get("t3-assistant-citation");
          if (!source || !highlight) return false;
          const opacity = getComputedStyle(source).getPropertyValue(
            "--assistant-citation-highlight-opacity",
          );
          return (
            Number(opacity) > 0.35 &&
            [...highlight].some(
              (range) =>
                source.contains(range.startContainer) && range.toString() === "release notes",
            )
          );
        }),
      )
      .toBe(true);
    await app.screenshot("return-to-passage");
  },
);
