import { expect, it } from "vite-plus/test";

import { hasRawHeading, renderWordsHtml } from "../wordsMarkdown.ts";
import { breakSoftLines, drawContextChips } from "./contextChips.ts";

// Non-message markdown with line breaks on, as a pull request body draws it; `⏎` is a `<br>`.
const broken = (markdown: string) => {
  const template = document.createElement("template");
  template.innerHTML = renderWordsHtml(markdown, true, false, true, false);
  breakSoftLines(template.content, !hasRawHeading(markdown));
  const text = (node: Node): string =>
    [...node.childNodes]
      .map((child) =>
        child instanceof Text ? child.data : child.nodeName === "BR" ? "⏎" : text(child),
      )
      .join("");
  return text(template.content).replace(/\s+/g, " ").trim();
};

it.each([
  // Markdown breaks, raw HTML inside or around it included, as remark-breaks broke them.
  ["one\ntwo **three\nfour**", "one⏎ two three⏎ four"],
  ["a <span>b\nc</span>\nd", "a b⏎ c⏎ d"],
  ["- item\n  next\n  - sub", "item⏎ next sub"],
  ["<div>\n\nfoo\nbar\n\n</div>", "foo⏎ bar"],
  ["Plan for today\nthen tomorrow\n===", "Plan for today⏎ then tomorrow"],
  // Raw HTML keeps its lines as written, as apps/web wordsHast's.
  ["<div>\nfoo\nbar\n</div>", "foo bar"],
  ["<ul>\n<li>\none\ntwo\n</li>\n</ul>", "one two"],
  ["<div>\n<h2>\n  Summary\n</h2>\n</div>", "Summary"],
  ["<table>\n<tr>\n<td>a\nb</td>\n</tr>\n</table>", "a b"],
  ["<details>\n<summary>Sum\nmary</summary>\n\ninner\nline\n\n</details>", "Sum mary inner⏎ line"],
  ["<blockquote>\nq\nr\n</blockquote>", "q r"],
  ["a <div>b\nc</div> d", "a b c d"],
  // A raw heading leaves every heading's lines as written.
  ["Plan for today\nthen tomorrow\n===\n\n<h2>raw</h2>", "Plan for today then tomorrow raw"],
])("breaks %j as apps/web does", (markdown, text) => {
  expect(broken(markdown)).toBe(text);
});

it("lays a right-to-left thread chip's title out right to left, as apps/web's ThreadContextChip", () => {
  const template = document.createElement("template");
  template.innerHTML = renderWordsHtml(
    "See [خطة الإصدار](t3-context://v1/thread/a) and [Plan](t3-context://v1/thread/b)",
    false,
    false,
  );
  const chip = (contextId: string) => ({
    contextId,
    kind: "thread",
    icon: "thread",
    fileIcon: null,
    title: null,
    ariaLabel: null,
    pressable: false,
    hidden: false,
  });
  drawContextChips(template.content, [chip("a"), chip("b")]);
  const labels = [...template.content.querySelectorAll("[data-slot=context-chip-label]")];
  expect(labels.map((label) => label.getAttribute("dir"))).toEqual(["rtl", "ltr"]);
});
