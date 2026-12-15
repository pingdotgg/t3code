import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";
import { prepareMarkdownChunk, splitMarkdown } from "@t3tools/shared/markdownChunks";
import { countThreadSearchOccurrences } from "@t3tools/shared/threadSearch";
import { expect, it } from "vite-plus/test";
import { wordsHast } from "~/markdown/wordsHast";
import {
  chunkedMarkdownFragmentIds,
  collectChunkFragments,
  copyMarkdownGap,
  findDocumentFragment,
  findFragmentDestination,
  renderedMarkdownText,
} from "./ChunkedMarkdown";

const count = (
  markdown: string,
  query: string,
  extensions?: Parameters<typeof renderedMarkdownText>[3],
) =>
  countThreadSearchOccurrences(
    renderedMarkdownText(markdown, false, { cwd: "/repo", dir: "/repo" }, extensions),
    query,
  );

it("counts a phrase across repeated spaces in a block, but not across two blocks", () => {
  expect(count("Please deploy  Café today", "deploy Café")).toBe(1);
  expect(count("deploy\n\nCafé", "deploy Café")).toBe(0);
});

it("skips the footnotes label that only screen readers get", () => {
  const markdown = "Release notes are out.[^1]\n\n[^1]: Footnotes live here.";
  expect(count(markdown, "notes")).toBe(2);
  expect(count(markdown, "Footnotes")).toBe(1);
  expect(count("[^1]\n\n[^1]: Detail here.", "Footnotes", { footnotes: "only" })).toBe(0);
  expect(count("[^1]\n\n[^1]: Detail here.", "Detail", { footnotes: "only" })).toBe(1);
});

it("searches a descriptive file link's label, not its hidden filename", () => {
  const markdown = "[Get the `notes.ts` packet](/repo/cases.zip) and [notes.ts](/repo/notes.ts)";
  expect(renderedMarkdownText(markdown, false, { cwd: "/repo", dir: "/repo" })).toBe(
    "Get the notes.ts packet and notes.ts",
  );
  expect(
    renderedMarkdownText("[Get ![the manifest](./manifest.json)](/repo/cases.zip)", false, {
      cwd: "/repo",
      dir: "/repo",
    }),
  ).toBe("Get the manifest");
});

it.each([
  { windowsDrivePaths: false, text: "See C:\\ci\\src\\app.ts, c:\\x\\app.ts and app.ts." },
  { windowsDrivePaths: true, text: "See app.ts · ci/src, app.ts · c:/x and app.ts · repo/src." },
])("keeps inline drive paths as code when windowsDrivePaths is $windowsDrivePaths", (row) => {
  const markdown = "See `C:\\ci\\src\\app.ts`, `c:\\x\\app.ts` and `src/app.ts`.";
  expect(
    renderedMarkdownText(markdown, false, {
      cwd: "/repo",
      dir: "/repo",
      windowsDrivePaths: row.windowsDrivePaths,
    }),
  ).toBe(row.text);
});

const fragmentHast = (markdown: string) =>
  wordsHast(markdown, {
    math: false,
    breaks: false,
    escapeHtml: false,
    insights: false,
    extensions: {},
  });

const chunkFragments = (markdown: string) => {
  const { chunks, definitions, footnotes } = splitMarkdown(markdown, undefined, {
    math: false,
    mathHtmlBlocks: true,
  });
  return chunks.map((chunk, index) => {
    const { text } = prepareMarkdownChunk(chunk.text, index, definitions, footnotes);
    return { index, fragments: collectChunkFragments(fragmentHast(maskMarkdownFrontmatter(text))) };
  });
};

function resolveFragment(pieces: ReturnType<typeof chunkFragments>, href: string) {
  const { id, fallbackId } = chunkedMarkdownFragmentIds(href, false);
  return findDocumentFragment(pieces, id, fallbackId);
}

it.each([false, true])(
  "resolves literal heading IDs without confusing them with aliases (split: %s)",
  (split) => {
    const padding = split ? "Words. ".repeat(870) + "\n\n" : "";
    const pieces = chunkFragments("# Deployment\n\n" + padding + "# User Content Deployment\n");
    expect(pieces.length > 1).toBe(split);
    expect(resolveFragment(pieces, "#deployment")).toEqual({ index: 0, id: "deployment" });
    expect(resolveFragment(pieces, "#user-content-deployment")).toEqual({
      index: pieces.length - 1,
      id: "user-content-deployment",
    });
  },
);

it("keeps a literal authored HTML ID ahead of an earlier alias and reserves it for heading numbering", () => {
  const separateChunks = Array.from(
    { length: 10 },
    (_, index) => "## Filler " + index + "\n\n" + "Words. ".repeat(300),
  ).join("\n\n");
  const pieces = chunkFragments(
    "# Deployment\n\n" +
      separateChunks +
      '\n\n<a id="user-content-deployment">Custom</a>\n\n# User Content Deployment\n',
  );
  const target = resolveFragment(pieces, "#user-content-deployment");
  expect(target?.index).toBeGreaterThan(0);
  expect(target?.index).toBeLessThan(pieces.length - 1);
  expect(target?.id).toBe("user-content-deployment");
  expect(resolveFragment(pieces, "#user-content-deployment-1")).toEqual({
    index: pieces.length - 1,
    // The heading has an unnumbered ID inside its own chunk.
    id: "user-content-deployment",
  });
  expect(resolveFragment(chunkFragments('<a id="#topic">Topic</a>'), "#%23topic")).toEqual({
    index: 0,
    id: "#topic",
  });
});

it("preserves legacy aliases but does not treat an empty fallback as a match", () => {
  expect(resolveFragment(chunkFragments("# Deployment"), "#user-content-deployment")).toEqual({
    index: 0,
    id: "deployment",
  });
  expect(resolveFragment(chunkFragments("# User Content Deployment"), "#deployment")).toEqual({
    index: 0,
    id: "user-content-deployment",
  });
  const explicit = chunkFragments('<a id="user-content-">Custom</a>');
  expect(resolveFragment(explicit, "#user-content-")).toEqual({ index: 0, id: "user-content-" });
  expect(resolveFragment(explicit, "#user-content-user-content-")).toBeNull();
});

it("uses the file preview lookup IDs for both directions of a footnote link", () => {
  const tree = fragmentHast("See note[^a].\n\n[^a]: Details.");
  const fragments = collectChunkFragments(tree).map((fragment) => fragment.id);
  const hrefs = new Set<string>();
  function visit(node: typeof tree | (typeof tree.children)[number]) {
    if (node.type === "element" && typeof node.properties.href === "string") {
      hrefs.add(node.properties.href);
    }
    if ("children" in node) {
      for (const child of node.children) visit(child);
    }
  }
  visit(tree);
  expect([...hrefs]).toEqual(["#user-content-fn-1", "#user-content-fnref-1"]);
  const note = chunkedMarkdownFragmentIds("#user-content-fn-1", true);
  const backlink = chunkedMarkdownFragmentIds("#user-content-fnref-1", true);
  expect(note.isFootnoteTarget).toBe(true);
  expect(backlink.refMatch?.[1]).toBe("1");
  expect(note.id).toBe("user-content-fn-1");
  expect(backlink.id).toBe("user-content-fnref-1");
  expect(fragments).toContain(note.id);
  expect(fragments).toContain(backlink.id);
  expect(fragments).toContain(note.decodedId);
  // An authored id that looks like a footnote is still found where it is mounted.
  const authored = chunkedMarkdownFragmentIds("#fn-2", true);
  expect(authored.isFootnoteTarget).toBe(true);
  expect(
    collectChunkFragments(fragmentHast('<span id="fn-2">Target</span>')).map((f) => f.id),
  ).toEqual([authored.decodedId]);

  // A missing note does not claim the footnotes row; the link reaches the authored id instead.
  const file = [
    "[Jump](#user-content-fn-2)",
    "Words. ".repeat(180),
    '<span id="fn-2">Target</span>',
    "Note[^a].",
    "More. ".repeat(1100),
    "# End",
    "[^a]: Only note.",
  ].join("\n\n");
  const { footnotes } = splitMarkdown(file, undefined, { math: false, mathHtmlBlocks: true });
  const pieces = chunkFragments(file);
  expect(pieces.length).toBeGreaterThan(1);
  const destination = (href: string) =>
    findFragmentDestination(
      chunkedMarkdownFragmentIds(href, true),
      footnotes,
      pieces.length,
      () => pieces,
    );
  expect(destination("#user-content-fn-2")).toEqual({ index: 0, id: "fn-2" });
  expect(destination("#user-content-fn-1")).toEqual({
    index: pieces.length,
    id: "user-content-fn-1",
  });
});

it("keeps code literal and preserves CRLF paragraph boundaries around rendered parts of a large copy", () => {
  const code =
    "```java\r\nList<String> names; // arr[i] { [key: string]: T } [^example]\r\n```\r\n";
  const filler = code.repeat(100) + "\r";
  const chunks = [
    ...Array.from({ length: 30 }, () => ({ text: filler, lines: 301 })),
    { text: "<!-- hidden -->\r\n\r\nVisible\r\n\r", lines: 4 },
    { text: "Next\r\n\r", lines: 2 },
  ];
  const text = copyMarkdownGap({
    chunks,
    start: 0,
    end: chunks.length,
    definitions: "[unused]: https://example.org",
    render: (source) => renderedMarkdownText(source, false, { cwd: "/repo", dir: "/repo" }).trim(),
  });
  expect(text.startsWith(code)).toBe(true);
  expect(text.endsWith("Visible\r\n\r\nNext")).toBe(true);
});
