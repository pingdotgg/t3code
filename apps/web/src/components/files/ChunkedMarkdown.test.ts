import { setMarkdownTaskChecked } from "@t3tools/shared/markdownTaskEdits";
import { countThreadSearchOccurrences } from "@t3tools/shared/threadSearch";
import type { Element, Nodes } from "hast";
import { expect, it } from "vite-plus/test";

import { renderedMarkdownText } from "./ChunkedMarkdown";
import { findMarkdownFragment, type MarkdownPiece, markdownPieces } from "./markdownPieces";

const shownText = (markdown: string, windowsDrivePaths?: boolean, math = false) =>
  markdownPieces(markdown, math)
    .map((piece) =>
      renderedMarkdownText(piece.findTree, { cwd: "/repo", dir: "/repo", windowsDrivePaths }),
    )
    .join("\0");

const count = (markdown: string, query: string, math = false) =>
  countThreadSearchOccurrences(shownText(markdown, undefined, math), query);

it("counts a phrase across repeated spaces in a block, but not across two blocks", () => {
  expect(count("Please deploy  Café today", "deploy Café")).toBe(1);
  expect(count("deploy\n\nCafé", "deploy Café")).toBe(0);
  expect(
    count("Energy $E = mc^2$ holds.\n\n$$\n\\alpha\n$$", "Energy $E = mc^2$ holds", true),
  ).toBe(1);
  expect(count("Energy $E = mc^2$ holds.\n\n$$\n\\alpha\n$$", "holds. $$", true)).toBe(0);
});

it("skips the footnotes label that only screen readers get", () => {
  const markdown = "Release notes are out.[^1]\n\n[^1]: Footnotes live here.";
  expect(count(markdown, "notes")).toBe(2);
  expect(count(markdown, "Footnotes")).toBe(1);
});

it("searches a descriptive file link's label, not its hidden filename", () => {
  const markdown = "[Get the `notes.ts` packet](/repo/cases.zip) and [notes.ts](/repo/notes.ts)";
  expect(shownText(markdown)).toBe("Get the notes.ts packet and notes.ts");
  expect(shownText("[Get ![the manifest](./manifest.json)](/repo/cases.zip)")).toBe(
    "Get the manifest",
  );
});

it("selects the theme-matching picture source when disambiguating file chips", () => {
  const markdown =
    '<picture><source media="(prefers-color-scheme: dark)" srcset="/repo/dark/index.ts"><img src="/repo/light/index.ts"></picture> and [index.ts](/repo/server/index.ts)';
  const textFor = (theme: "dark" | "light") =>
    markdownPieces(markdown, false)
      .map((piece) => renderedMarkdownText(piece.findTree, { cwd: "/repo", dir: "/repo", theme }))
      .join("\0");
  expect(textFor("dark")).toBe("index.ts · repo/dark and index.ts · repo/server");
  expect(textFor("light")).toBe("index.ts · repo/light and index.ts · repo/server");
  expect(
    shownText("<pre><b><code>src/index.ts</code></b></pre>\n\n<code>lib/index.ts</code>")
      .split("\0")
      .filter((part) => part.trim()),
  ).toEqual(["index.ts · repo/src", "index.ts · repo/lib"]);
  expect(
    shownText("```\nsrc/index.ts\n```\n\n`lib/index.ts`")
      .split("\0")
      .filter((part) => part.trim()),
  ).toEqual(["src/index.ts\n", "index.ts"]);
});

it.each([
  {
    name: "inline",
    markdown: "See `C:\\ci\\src\\app.ts`, `c:\\x\\app.ts` and `src/app.ts`.",
    windowsDrivePaths: false,
    text: "See C:\\ci\\src\\app.ts, c:\\x\\app.ts and app.ts.",
  },
  {
    name: "inline",
    markdown: "See `C:\\ci\\src\\app.ts`, `c:\\x\\app.ts` and `src/app.ts`.",
    windowsDrivePaths: true,
    text: "See app.ts · ci/src, app.ts · c:/x and app.ts · repo/src.",
  },
  {
    name: "prose",
    markdown: "See C:\\ci\\src\\app.ts, c:\\x\\app.ts and `src/app.ts`.",
    windowsDrivePaths: false,
    text: "See C:\\ci\\src\\app.ts, c:\\x\\app.ts and app.ts.",
  },
  {
    name: "prose",
    markdown: "See C:\\ci\\src\\app.ts, c:\\x\\app.ts and `src/app.ts`.",
    windowsDrivePaths: true,
    text: "See app.ts · ci/src, app.ts · c:/x and app.ts · repo/src.",
  },
  {
    name: "explicit link",
    markdown: "See [C:\\ci\\src\\app.ts](file:///C:/ci/src/app.ts) and `src/app.ts`.",
    windowsDrivePaths: false,
    text: "See app.ts · ci/src and app.ts · repo/src.",
  },
])(
  "handles $name drive paths when windowsDrivePaths is $windowsDrivePaths",
  ({ markdown, windowsDrivePaths, text }) => {
    expect(shownText(markdown, windowsDrivePaths)).toBe(text);
  },
);

const elements = (node: Nodes): Element[] =>
  node.type === "element"
    ? [node, ...node.children.flatMap(elements)]
    : node.type === "root"
      ? node.children.flatMap(elements)
      : [];
const find = (pieces: readonly MarkdownPiece[], matches: (node: Element) => boolean) =>
  pieces.flatMap((piece, index) =>
    elements(piece.tree)
      .filter(matches)
      .map((node) => ({ index, piece, node })),
  );
const filler = `${"Words. ".repeat(1200)}\n\n`;

it("resolves references, footnotes and repeated headings across the pieces of a file", () => {
  const pieces = markdownPieces(
    `# Setup\n\nSee [the docs][docs] and a note[^a].\n\n${filler}# Setup\n\nAgain[^a].\n\n${filler}[docs]: https://example.com/docs\n[^a]: Details.\n`,
    false,
  );
  const last = pieces.length - 1;
  expect(last).toBeGreaterThan(2);
  expect(find(pieces, (node) => node.properties.href === "https://example.com/docs")).toHaveLength(
    1,
  );
  expect(findMarkdownFragment(pieces, "#setup")).toEqual({ index: 0, id: "setup" });
  const second = findMarkdownFragment(pieces, "#setup-1")!;
  expect(second.id).toBe("setup-1");
  expect(second.index).toBeGreaterThan(0);
  expect(findMarkdownFragment(pieces, "#user-content-fn-1")?.index).toBe(last);
  expect(findMarkdownFragment(pieces, "#user-content-fnref-1")?.index).toBe(0);
  expect(findMarkdownFragment(pieces, "#user-content-fnref-1-2")).toEqual({
    index: second.index,
    id: "user-content-fnref-1-2",
  });
  expect(findMarkdownFragment(pieces, "#missing")).toBeNull();
});

it("prefers the id a link names over an earlier one that only an older link form matches", () => {
  const pieces = markdownPieces(
    `# Deployment\n\n${filler}# User Content Deployment\n\n<a id="#topic">Topic</a>`,
    false,
  );
  expect(findMarkdownFragment(pieces, "#user-content-deployment")).toEqual({
    index: pieces.length - 1,
    id: "user-content-deployment",
  });
  expect(findMarkdownFragment(pieces, "#%23topic")?.id).toBe("#topic");
  expect(
    findMarkdownFragment(markdownPieces("# Deployment", false), "#user-content-deployment"),
  ).toEqual({ index: 0, id: "deployment" });
});

it("checks the task that was clicked, in any piece and in a footnote", () => {
  const file = `---\ntitle: Plan\n---\n\n- [ ] one\n\n${filler}Text[^a].\n\n> - [ ] two\n\n[^a]: Note\n\n    - [ ] three\n\n${filler}`;
  const boxes = find(markdownPieces(file, false), (node) => node.tagName === "input");
  expect(boxes.map(({ index }) => index > 0)).toEqual([false, true, true]);
  for (const [at, task] of ["one", "two", "three"].entries()) {
    const { piece, node } = boxes[at]!;
    const offset = piece.start + node.position!.start.offset!;
    expect(setMarkdownTaskChecked(file, offset, true)).toBe(
      file.replace(`[ ] ${task}`, `[x] ${task}`),
    );
  }
});

it("drops unsafe link protocols", () => {
  const pieces = markdownPieces(
    `[a](javascript:alert(1)) <a href="javascript:alert(1)">b</a> [c][c]\n\n[c]: javascript:alert(1)`,
    false,
  );
  const links = find(pieces, (node) => node.tagName === "a");
  expect(links).toHaveLength(3);
  for (const { node } of links) expect(node.properties.href ?? "").toBe("");
});

it("cuts inside a wrapper around the whole file, and shows one huge block as text", () => {
  const code = "    x = 1\n".repeat(20_000);
  const pieces = markdownPieces(
    `<div align="center" id="top">\n\n${`${filler}## Part\n\n`.repeat(3)}\`\`\`py\n${code}\`\`\`\n\n</div>\n\nEnd`,
    false,
  );
  expect(pieces.length).toBeGreaterThan(4);
  const wrappers = find(pieces, (node) => node.tagName === "div");
  expect(wrappers.map(({ node }) => node.properties.align)).toEqual(
    pieces.slice(0, -1).map(() => "center"),
  );
  expect(wrappers.filter(({ node }) => node.properties.id !== undefined)).toHaveLength(1);
  expect(pieces.flatMap((piece) => piece.plainText ?? [])).toEqual([code.trimEnd()]);
});
