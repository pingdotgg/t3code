import { expect, it } from "vite-plus/test";

import { renderWordsHtml } from "../wordsMarkdown.ts";
import { groupChipPunctuation } from "./chipPunctuation.ts";

const groups = (markdown: string) => {
  const template = document.createElement("template");
  template.innerHTML = renderWordsHtml(markdown);
  groupChipPunctuation(template.content);
  return Array.from(
    template.content.querySelectorAll("span[class*='whitespace-nowrap']"),
    (group) => group.innerHTML.replace(/ (?:dir|data-inline-code)="[^"]*"/g, ""),
  );
};

it.each([
  [
    "Open [a.ts](./a.ts) and [b.ts](/b.ts). Run `src/b.ts`.",
    ['<a href="/b.ts">b.ts</a>.', "<code>src/b.ts</code>."],
  ],
  [
    "Changed **`a.ts`**: and *[b.ts](/b.ts)*, done",
    ["<strong><code>a.ts</code></strong>:", '<em><a href="/b.ts">b.ts</a></em>,'],
  ],
  ["**Moved it into `src/retry.ts`**.", []],
  ["See „`a.ts`“ and «`b.ts`» now", ["<code>a.ts</code>“", "<code>b.ts</code>»"]],
  ["```\n`a`.\n```", []],
])("keeps the punctuation after a chip on its line in %j, as apps/web", (markdown, expected) => {
  expect(groups(markdown)).toEqual(expected);
});
