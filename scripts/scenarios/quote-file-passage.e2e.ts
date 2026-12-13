/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "A file passage cites the second matching token and still supports line comments",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await browser.setViewport({ width: 1440, height: 900 });
    const project = await t3.project("checkout", {
      "pricing.ts": "export function total(price: number) {\n  return price + price;\n}\n",
    });
    const thread = await t3.thread({
      project,
      title: "Review checkout pricing",
      messages: ['See :codex-file-citation{path="pricing.ts" line_range_start="1"}'],
      model: "todo-list",
    });
    await t3.open(thread);
    await screen.getByRole("button", /^Agent See/).tap({ timeout: 120_000 });
    await screen.getByRole("link", /^pricing\.ts/).tap();

    // Measure the token inside the editor's shadow tree, then drag with the real pointer.
    const token = () =>
      browser.evaluate(() => {
        const line = document
          .querySelector("diffs-container")
          ?.shadowRoot?.querySelector('[data-line="2"]');
        if (!line) return null;
        const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
        let offset = "  return price + ".length;
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const length = node.textContent?.length ?? 0;
          if (offset >= length) {
            offset -= length;
            continue;
          }
          const range = document.createRange();
          range.setStart(node, offset);
          range.setEnd(node, offset + 5);
          if (range.toString() !== "price") return null;
          const { left, right, top, height } = range.getBoundingClientRect();
          return height ? { left, right, y: top + height / 2 } : null;
        }
        return null;
      });
    const selectPrice = async () => {
      await expect.poll(token).not.toBeNull();
      const box = await token();
      if (!box) throw new Error("Missing second price in pricing.ts");
      await browser.mouse.move(box.left + 1, box.y);
      await browser.mouse.down();
      await browser.mouse.move(box.right - 1, box.y);
      await browser.mouse.up();
      await expect
        .poll(() => browser.evaluate(() => window.getSelection()?.toString() ?? ""))
        .toBe("price");
    };
    await expect.poll(token).not.toBeNull();
    await app.screenshot("file-ready");
    await selectPrice();
    const cite = screen.getByRole("button", "Cite selection", { exact: true });
    const comment = screen.getByRole("button", "Comment on selected lines");
    try {
      await expect(cite).toBeVisible();
      await expect(comment).toBeVisible();
    } finally {
      await app.screenshot("file-selection");
    }
    await cite.tap();
    const link = screen.getByRole("link", /^View .*pricing\.ts.*: price$/);
    await expect(link).toBeVisible();
    await app.screenshot("file-citation-saved");
    await link.hover();
    await expect
      .poll(() =>
        browser.evaluate(() => {
          const preview = document.querySelector('[data-slot="preview-card-popup"]');
          const mark = preview?.querySelector("mark");
          if (!preview || mark?.textContent !== "price") return false;
          const before = document.createRange();
          before.selectNodeContents(preview);
          before.setEndBefore(mark);
          return before.toString().endsWith("return price + ");
        }),
      )
      .toBe(true);
    await app.screenshot("file-quote-preview");
    await link.tap();
    await expect
      .poll(() =>
        browser.evaluate(() => {
          const line = document
            .querySelector("diffs-container")
            ?.shadowRoot?.querySelector('[data-line="2"]');
          const [range] = CSS.highlights.get("t3-file-citation") ?? [];
          if (!range || !line?.contains(range.startContainer) || range.toString() !== "price")
            return false;
          const before = document.createRange();
          before.selectNodeContents(line);
          before.setEnd(range.startContainer, range.startOffset);
          return before.toString() === "  return price + ";
        }),
      )
      .toBe(true);
    await app.screenshot("file-quote-return");
    await selectPrice();
    await expect(comment).toBeVisible();
    await app.screenshot("file-reselected");
    await comment.tap();
    const draft = screen.getByRole("textbox", "Comment on lines L2", { exact: true });
    await expect(draft).toBeVisible();
    await app.screenshot("file-comment-draft");
    await draft.fill("Should the second price be a tax amount?");
    await app.screenshot("file-line-comment");
  },
);
