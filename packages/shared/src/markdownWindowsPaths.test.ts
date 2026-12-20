import { expect, it } from "vite-plus/test";
import { unified } from "unified";
import remarkParse from "remark-parse";

import { remarkKeepWindowsPaths } from "./markdownWindowsPaths.ts";

it.each([[String.raw`C:\R&D folder\.t3\shot.png`, String.raw`C:\R&D folder\.t3\shot.png`]])(
  "preserves separators and decodes references once in %s",
  (authored, expected) => {
    const parser = unified().use(remarkParse).use(remarkKeepWindowsPaths);
    for (const prefix of ["", "!"]) {
      expect(parser.parse(`${prefix}[shot](<${authored}>)`)).toMatchObject({
        children: [{ children: [{ url: expected }] }],
      });
    }
    expect(parser.parse(`[shot]: <${authored}>`)).toMatchObject({
      children: [{ type: "definition", url: expected }],
    });
  },
);

it("decodes prose escapes after an escaped drive colon, as copied chat text writes them", () => {
  const parser = unified().use(remarkParse).use(remarkKeepWindowsPaths);
  expect(parser.parse(String.raw`C\:\proj\\\_\_init\_\_.py and C:\me\.t3\shot.png`)).toMatchObject({
    children: [{ children: [{ value: String.raw`C:\proj\__init__.py and C:\me\.t3\shot.png` }] }],
  });
});

it("keeps a parenthesized folder in a drive path destination, as the web renderer does", () => {
  const parser = unified().use(remarkParse).use(remarkKeepWindowsPaths);
  const link = String.raw`C:\app\(group)\[id]\page.tsx:4`;
  const image = String.raw`C:\a\(b)\(c)\__init__.png`;
  const markdown = `[page](${link}) ![shot](${image} "t") next`;
  expect(parser.parse(markdown)).toMatchObject({
    children: [
      {
        children: [
          { type: "link", url: link, position: { end: { offset: 8 + link.length } } },
          { type: "text", value: " " },
          { type: "image", url: image },
          { type: "text", value: " next" },
        ],
      },
    ],
  });
});

it.each([
  // The `)` is the link's own: nothing after a folder group would close the link.
  [String.raw`[draft](C:\app\(draft.txt) end`, String.raw`C:\app\(draft.txt`, " end"],
  // In an HTML block the destination is text, which keeps its backslash.
  [String.raw`<div>[a](C:\app\(g)\a.ts)</div>`, undefined, undefined],
])("leaves %s as micromark reads it", (markdown, url, rest) => {
  const parser = unified().use(remarkParse).use(remarkKeepWindowsPaths);
  const tree = parser.parse(markdown);
  if (url === undefined)
    expect(tree).toMatchObject({ children: [{ type: "html", value: markdown }] });
  else
    expect(tree).toMatchObject({
      children: [
        {
          children: [
            { type: "link", url },
            { type: "text", value: rest },
          ],
        },
      ],
    });
});
