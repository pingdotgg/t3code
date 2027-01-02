import { expect, it } from "vite-plus/test";
import { unified } from "unified";
import remarkParse from "remark-parse";

import {
  markdownWithWindowsPathDestinations,
  remarkKeepWindowsPaths,
} from "./markdownWindowsPaths.ts";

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

it("escapes Windows destinations so a plain parser keeps every backslash", () => {
  const path = String.raw`C:\work\.t3\a.md`;
  const source = `\uFEFF[x](${path}), [y](<${path}>) and [z]\n\n[z]: ${path}`;
  const urls: string[] = [];
  const collect = (node: { url?: string; children?: readonly unknown[] }) => {
    if (node.url !== undefined) urls.push(node.url);
    node.children?.forEach((child) => collect(child as typeof node));
  };
  collect(unified().use(remarkParse).parse(markdownWithWindowsPathDestinations(source)) as never);
  expect(urls).toEqual([path, path, path]);
});
