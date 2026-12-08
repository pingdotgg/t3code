import { describe, expect, it } from "vite-plus/test";

import { loadMarkdownHtmlParser } from "@t3tools/client-runtime/markdown-html";
import { markdownLinksJson, markdownWithMultilineFileLinks } from "./markdownDocument.ts";
import { markdownImageDocument, rewriteInlineMarkdownImages } from "./markdownImages.ts";

const markdownParts = (source: string) => markdownImageDocument(source).parts;
const inlineImageUrls = (source: string) =>
  markdownImageDocument(source).inlineImages.map(({ image }) => image.url);

describe("markdownParts", () => {
  it("splits out images alone on a line, but not ones in code or lists", () => {
    const markdown = [
      "Before",
      "![shot](./shot.png)",
      "```",
      "![code](./code.png)",
      "```",
      "- ![listed](./listed.png)",
    ].join("\n");
    expect(markdownParts(markdown)).toEqual([
      { kind: "markdown", line: 0, text: "Before" },
      { kind: "image", line: 1, image: { alt: "shot", url: "./shot.png" } },
      {
        kind: "markdown",
        line: 2,
        text: "```\n![code](./code.png)\n```\n- ![listed](./listed.png)",
      },
    ]);
    const longPrefix = "An earlier paragraph in a long reply.\r\n\r\n".repeat(150);
    expect(markdownParts(longPrefix + markdown)).toEqual([
      { kind: "markdown", line: 0, text: longPrefix + "Before" },
      { kind: "image", line: 301, image: { alt: "shot", url: "./shot.png" } },
      {
        kind: "markdown",
        line: 302,
        text: "```\n![code](./code.png)\n```\n- ![listed](./listed.png)",
      },
    ]);

    const listedExample = [
      "- ```markdown",
      "  ![code](./code.png)",
      "  ```",
      "![after](./after.png)",
    ].join("\n");
    expect(markdownParts(listedExample).map((part) => part.kind)).toEqual(["markdown", "image"]);

    // A fence left of the item's content column ends the item and opens a new code block.
    const outdentedFence = ["- ```", "  sample", "```", "![code](./code.png)", "```"].join("\n");
    expect(markdownParts(outdentedFence).map((part) => part.kind)).toEqual(["markdown"]);

    // An unclosed list fence ends with its list item.
    const leftList = ["- ```md", "    example", "", "![outside](./outside.png)"].join("\n");
    expect(markdownParts(leftList).map((part) => part.kind)).toEqual(["markdown", "image"]);
  });

  it("splits consecutive absolute-path images directly under a heading/caption line", () => {
    const markdown = [
      "**Duo Landscape Timeline — Before vs After**",
      "![Before: Duo Landscape](/Users/julius/.t3/scratch/before.png)",
      "![After: Duo Landscape](/Users/julius/.t3/scratch/after.png)",
      "",
      "Follow-up text.",
    ].join("\n");
    expect(markdownParts(markdown)).toEqual([
      { kind: "markdown", line: 0, text: "**Duo Landscape Timeline — Before vs After**" },
      {
        kind: "image",
        line: 1,
        image: { alt: "Before: Duo Landscape", url: "/Users/julius/.t3/scratch/before.png" },
      },
      {
        kind: "image",
        line: 2,
        image: { alt: "After: Duo Landscape", url: "/Users/julius/.t3/scratch/after.png" },
      },
      { kind: "markdown", line: 3, text: "\nFollow-up text." },
    ]);
  });

  it("splits multiple images on the same line, trailing images after prose, and HTML img tags", async () => {
    const markdown = [
      "![Before](/tmp/before.png) ![After](/tmp/after.png)",
      "Result: ![Shot](file:///Users/julius/shot(1).png)",
      '<img title="More > less" src="/Users/julius/html.png" alt="HTML Shot" />',
    ].join("\n");
    const html = await loadMarkdownHtmlParser();
    expect(markdownImageDocument(markdown, html).parts).toEqual([
      { kind: "image", line: 0, image: { alt: "Before", url: "/tmp/before.png" } },
      { kind: "image", line: 0, slot: 1, image: { alt: "After", url: "/tmp/after.png" } },
      { kind: "markdown", line: 1, text: "Result:" },
      { kind: "image", line: 1, image: { alt: "Shot", url: "file:///Users/julius/shot(1).png" } },
      { kind: "image", line: 2, image: { alt: "HTML Shot", url: "/Users/julius/html.png" } },
    ]);
  });

  it("resolves reference-style images and preserves linked badges and mid-sentence inline images", () => {
    const markdown = [
      "![Ref Shot][shot]",
      "[![Build](https://img.shields.io/badge/build-passing-green)](https://ci.example.com)",
      "Look at ![inline](./dot.png) inside prose.",
      "",
      "[shot]: /Users/julius/ref.png",
    ].join("\n");
    expect(markdownParts(markdown)).toEqual([
      { kind: "image", line: 0, image: { alt: "Ref Shot", url: "/Users/julius/ref.png" } },
      {
        kind: "markdown",
        line: 1,
        text: [
          "[![Build](https://img.shields.io/badge/build-passing-green)](https://ci.example.com)",
          "Look at ![inline](./dot.png) inside prose.",
          "",
          "[shot]: /Users/julius/ref.png",
        ].join("\n"),
      },
    ]);
    expect(
      markdownParts(
        "See [the docs][docs].\n\n![Shot](./shot.png)\n\n[docs]: https://example.com/docs",
      )[0],
    ).toMatchObject({
      kind: "markdown",
      text: "[docs]: https://example.com/docs\n\nSee [the docs][docs].\n",
    });
  });

  it("lifts a standalone image out of a top-level HTML wrapper", async () => {
    const html = await loadMarkdownHtmlParser();
    const source = '<div>\n<img src="/tmp/a.png">\n</div>';
    expect(markdownImageDocument(source, html).parts).toContainEqual({
      kind: "image",
      line: 1,
      image: { alt: "", url: "/tmp/a.png" },
    });
    expect(markdownImageDocument(source.replaceAll("div", "a"), html).parts).toEqual([
      { kind: "markdown", line: 0, text: source.replaceAll("div", "a") },
    ]);
  });

  it("handles angle-bracketed paths with spaces, titles, and CRLF line endings", () => {
    const markdown = '  ![My Shot](</Users/julius/My Shots/a.png> "Title")\\\r\nNext line';
    expect(markdownParts(markdown)).toEqual([
      { kind: "image", line: 0, image: { alt: "My Shot", url: "/Users/julius/My Shots/a.png" } },
      { kind: "markdown", line: 1, text: "Next line" },
    ]);
  });
});

describe("inline markdown image extraction and rewriting", () => {
  it("keeps escaped pipes in image descriptions inside GFM tables when signing", () => {
    const markdown = String.raw`| Image | Note |
| --- | --- |
| ![A\|B](/tmp/a.png "X\|Y") | After |`;
    const signedUrl = "https://example.com/signed";
    const rewritten = rewriteInlineMarkdownImages(
      markdownImageDocument(markdown),
      new Map([["/tmp/a.png", signedUrl]]),
    );
    expect(rewritten).toEqual([
      { kind: "markdown", line: 0, text: markdown.replace("/tmp/a.png", signedUrl) },
    ]);
  });

  it("extracts and rewrites nested images in lists and tables without touching code", () => {
    const markdown = [
      '- ![Shot](/Users/julius/a.png "Screenshot")',
      "| ![Table](./b.png) | `![Ignored](/Users/julius/c.png)` |",
      "```md",
      "![Code](/Users/julius/d.png)",
      "```",
      "> ```md",
      "> ![Quoted code](./quoted.png)",
      "> ```",
    ].join("\n");
    expect(inlineImageUrls(markdown)).toEqual(["/Users/julius/a.png", "./b.png"]);
    const rewritten = rewriteInlineMarkdownImages(
      markdownImageDocument(markdown),
      new Map([
        ["/Users/julius/a.png", "http://127.0.0.1:4100/api/assets/signed-a"],
        ["./b.png", "http://127.0.0.1:4100/api/assets/signed-b"],
      ]),
    )
      .flatMap((part) => (part.kind === "markdown" ? [part.text] : []))
      .join("\n");
    expect(rewritten).toContain(
      '- ![Shot](http://127.0.0.1:4100/api/assets/signed-a "Screenshot")',
    );
    expect(rewritten).toContain("| ![Table](http://127.0.0.1:4100/api/assets/signed-b) |");
    expect(rewritten).toContain("`![Ignored](/Users/julius/c.png)`");
    expect(rewritten).toContain("![Code](/Users/julius/d.png)");
  });

  it("keeps fenced images literal after a fence line with trailing text", () => {
    for (const fence of ["~~~", "```"]) {
      const markdown = [fence, `${fence}not-a-close`, "![code](./code.png)", fence].join("\n");
      expect(markdownParts(markdown)).toEqual([{ kind: "markdown", line: 0, text: markdown }]);
      expect(inlineImageUrls(markdown)).toEqual([]);
      expect(
        rewriteInlineMarkdownImages(
          markdownImageDocument(markdown),
          new Map([["./code.png", "https://signed"]]),
        ),
      ).toEqual(markdownParts(markdown));
    }
  });

  it("still opens a fence with an info string and closes it with trailing spaces", () => {
    const markdown = ["~~~md", "![code](./code.png)", "~~~ \t", "![shot](./shot.png)"].join("\n");
    expect(markdownParts(markdown)).toEqual([
      { kind: "markdown", line: 0, text: "~~~md\n![code](./code.png)\n~~~ \t" },
      { kind: "image", line: 3, image: { alt: "shot", url: "./shot.png" } },
    ]);
    expect(inlineImageUrls(markdown)).toEqual([]);
  });
});

describe("markdownLinksJson", () => {
  it("turns file links and file path code spans into pills, leaving web links alone", () => {
    const entries = JSON.parse(
      markdownLinksJson(
        "See [the view](apps/web/src/View.tsx:12), `packages/shared/src/path.ts` and [docs](https://example.com).",
        "#0096af",
      ),
    );
    expect(
      entries.map((entry: { url: string; pill: { label: string } }) => entry.pill.label),
    ).toEqual(["View.tsx · L12", "path.ts"]);
    expect(entries[0].icon).toBe("file-icons/pierre_react.png");
  });

  it("uses the default file icon for filenames matching Object.prototype keys", () => {
    const entries = JSON.parse(
      markdownLinksJson(
        "See [proto](src/foo.constructor) and [toString](src/toString).",
        "#0096af",
      ),
    );
    expect(entries.map((entry: { icon: string }) => entry.icon)).toEqual([
      "file-icons/pierre_default.png",
      "file-icons/pierre_default.png",
    ]);
  });

  it("links file paths split across lines inside inline code spans and blockquotes", () => {
    const markdown = [
      "Open `/Users/me/Mobile",
      "Documents/spec.md` and:",
      "> Check `/Users/me/My",
      "> Folder/notes.md:10`",
      "```",
      "`/Users/me/Fenced",
      "Code/ignored.md`",
      "```",
    ].join("\n");
    const prepared = markdownWithMultilineFileLinks(markdown);
    expect(prepared).toContain(
      "[/Users/me/Mobile Documents/spec.md](</Users/me/Mobile Documents/spec.md>)",
    );
    expect(prepared).toContain(
      "[/Users/me/My Folder/notes.md:10](</Users/me/My Folder/notes.md:10>)",
    );
    expect(prepared).toContain("`/Users/me/Fenced\nCode/ignored.md`");
    const entries = JSON.parse(markdownLinksJson(prepared, "#0096af"));
    expect(entries.map((entry: { pill: { label: string } }) => entry.pill.label)).toEqual([
      "spec.md",
      "notes.md · L10",
    ]);
  });
});
