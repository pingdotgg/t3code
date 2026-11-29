import { Node } from "@tiptap/core";

import { markdownTree } from "~/markdown/wordsHast";

export const ComposerTableExtension = Node.create({
  name: "composerTable",
  group: "block",
  content: "text*",
  marks: "",
  code: true,
  defining: true,
  isolating: true,
  parseHTML: () => [{ tag: "pre[data-composer-table]" }],
  renderHTML: () => ["pre", { "data-composer-table": "" }, 0],
});

/** Only top-level GFM tables become previews; fences and nested lists keep their source. */
export function composerTableLines(text: string): Map<number, number> {
  const ranges = new Map<number, number>();
  if (!text.includes("|")) return ranges;
  const lines = text.split("\n");
  for (let index = 0; index + 1 < lines.length; index += 1) {
    if (
      /^[ \t]/.test(lines[index]!) ||
      !lines[index]!.includes("|") ||
      !/^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/.test(lines[index + 1]!)
    )
      continue;
    let end = index + 1;
    while (end + 1 < lines.length && lines[end + 1]!.includes("|")) end += 1;
    const parsed = markdownTree(lines.slice(index, end + 1).join("\n"), { skipHtml: true });
    if (
      parsed.children.length !== 1 ||
      parsed.children[0]?.type !== "element" ||
      parsed.children[0].tagName !== "table"
    )
      continue;
    ranges.set(index, end);
    index = end;
  }
  return ranges;
}
